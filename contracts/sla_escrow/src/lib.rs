#![no_std]
//! SLA escrow for paid API calls.
//!
//! A provider keeps a bond in this contract. For every API call an agent paid with x402,
//! the provider's operator opens an escrow entry keyed by the x402 settlement transaction
//! hash, locking `amount` of the bond as a guarantee. When the call is served, the operator
//! settles it exactly once with the hash of the response and a refund in basis points
//! (0 = SLA met, 10000 = full refund). If the operator never settles before the deadline,
//! anyone can call `expire` and the payer gets a full refund from the bond.
//!
//! The settled entry doubles as a verifiable receipt: payer, amount, request hash,
//! response hash and refund, all keyed by the payment transaction.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN,
    Env,
};

#[cfg(test)]
mod test;

const DAY_IN_LEDGERS: u32 = 17_280;
const INSTANCE_BUMP: u32 = 30 * DAY_IN_LEDGERS;
const INSTANCE_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const ESCROW_BUMP: u32 = 90 * DAY_IN_LEDGERS;
const ESCROW_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const MAX_BPS: u32 = 10_000;

#[cfg(not(feature = "v2"))]
const VERSION: u32 = 1;
#[cfg(feature = "v2")]
const VERSION: u32 = 2;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
    InsufficientBond = 2,
    NotFound = 3,
    NotExpired = 4,
    InvalidRefund = 5,
    InvalidDeadline = 6,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    Open = 0,
    Settled = 1,
    Expired = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Escrow {
    pub payer: Address,
    pub amount: i128,
    pub request_hash: BytesN<32>,
    pub response_hash: BytesN<32>,
    pub opened_at: u64,
    pub deadline: u64,
    pub settled_at: u64,
    pub refund_bps: u32,
    pub status: Status,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Stats {
    pub admin: Address,
    pub operator: Address,
    pub token: Address,
    pub bond: i128,
    pub locked: i128,
    pub available: i128,
}

#[cfg(feature = "v2")]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub payment_tx: BytesN<32>,
    pub payer: Address,
    pub paid: i128,
    pub refunded: i128,
    pub request_hash: BytesN<32>,
    pub response_hash: BytesN<32>,
    pub status: Status,
    pub settled_at: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Operator,
    Token,
    Bond,
    Locked,
    Escrow(BytesN<32>),
}

#[contractevent]
pub struct Opened {
    #[topic]
    pub request_id: BytesN<32>,
    pub payer: Address,
    pub amount: i128,
    pub deadline: u64,
}

#[contractevent]
pub struct Settled {
    #[topic]
    pub request_id: BytesN<32>,
    pub refund_bps: u32,
    pub refunded: i128,
    pub response_hash: BytesN<32>,
}

#[contractevent]
pub struct Expired {
    #[topic]
    pub request_id: BytesN<32>,
    pub refunded: i128,
}

#[cfg(feature = "v2")]
#[contractevent]
pub struct ReceiptIssued {
    #[topic]
    pub request_id: BytesN<32>,
    pub payer: Address,
    pub paid: i128,
    pub version: u32,
}

#[contract]
pub struct SlaEscrow;

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_THRESHOLD, INSTANCE_BUMP);
}

fn read_i128(env: &Env, key: &DataKey) -> i128 {
    env.storage().instance().get(key).unwrap_or(0)
}

fn admin(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Admin).unwrap()
}

fn operator(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Operator).unwrap()
}

fn token_client(env: &Env) -> token::Client<'_> {
    let token: Address = env.storage().instance().get(&DataKey::Token).unwrap();
    token::Client::new(env, &token)
}

fn save_escrow(env: &Env, request_id: &BytesN<32>, escrow: &Escrow) {
    let key = DataKey::Escrow(request_id.clone());
    env.storage().persistent().set(&key, escrow);
    env.storage()
        .persistent()
        .extend_ttl(&key, ESCROW_THRESHOLD, ESCROW_BUMP);
}

fn load_escrow(env: &Env, request_id: &BytesN<32>) -> Option<Escrow> {
    env.storage()
        .persistent()
        .get(&DataKey::Escrow(request_id.clone()))
}

/// Pays `amount` out of the bond back to the payer and releases the lock.
fn release(env: &Env, escrow: &Escrow, refund: i128) {
    let locked = read_i128(env, &DataKey::Locked) - escrow.amount;
    env.storage().instance().set(&DataKey::Locked, &locked);
    if refund > 0 {
        token_client(env).transfer(&env.current_contract_address(), &escrow.payer, &refund);
        let bond = read_i128(env, &DataKey::Bond) - refund;
        env.storage().instance().set(&DataKey::Bond, &bond);
    }
}

#[contractimpl]
impl SlaEscrow {
    pub fn __constructor(env: Env, admin: Address, token: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Operator, &admin);
        env.storage().instance().set(&DataKey::Token, &token);
        env.storage().instance().set(&DataKey::Bond, &0i128);
        env.storage().instance().set(&DataKey::Locked, &0i128);
        bump_instance(&env);
    }

    /// Admin sets the service account allowed to open and settle escrows.
    pub fn set_operator(env: Env, operator: Address) {
        admin(&env).require_auth();
        env.storage().instance().set(&DataKey::Operator, &operator);
        bump_instance(&env);
    }

    /// Anyone (normally the provider) adds funds to the guarantee bond.
    pub fn deposit_bond(env: Env, from: Address, amount: i128) -> Result<i128, Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        from.require_auth();
        token_client(&env).transfer(&from, &env.current_contract_address(), &amount);
        let bond = read_i128(&env, &DataKey::Bond) + amount;
        env.storage().instance().set(&DataKey::Bond, &bond);
        bump_instance(&env);
        Ok(bond)
    }

    /// Admin withdraws bond that is not locked by open escrows.
    pub fn withdraw_bond(env: Env, to: Address, amount: i128) -> Result<i128, Error> {
        admin(&env).require_auth();
        let bond = read_i128(&env, &DataKey::Bond);
        let locked = read_i128(&env, &DataKey::Locked);
        if amount <= 0 || amount > bond - locked {
            return Err(Error::InvalidAmount);
        }
        token_client(&env).transfer(&env.current_contract_address(), &to, &amount);
        env.storage().instance().set(&DataKey::Bond, &(bond - amount));
        bump_instance(&env);
        Ok(bond - amount)
    }

    /// Opens the guarantee for one paid call. Idempotent: returns `false` if
    /// `request_id` (the x402 settlement tx hash) was already opened.
    pub fn open(
        env: Env,
        request_id: BytesN<32>,
        payer: Address,
        amount: i128,
        request_hash: BytesN<32>,
        deadline: u64,
    ) -> Result<bool, Error> {
        operator(&env).require_auth();
        bump_instance(&env);
        if load_escrow(&env, &request_id).is_some() {
            return Ok(false);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let now = env.ledger().timestamp();
        if deadline <= now {
            return Err(Error::InvalidDeadline);
        }
        let bond = read_i128(&env, &DataKey::Bond);
        let locked = read_i128(&env, &DataKey::Locked);
        if bond - locked < amount {
            return Err(Error::InsufficientBond);
        }
        env.storage()
            .instance()
            .set(&DataKey::Locked, &(locked + amount));
        let escrow = Escrow {
            payer: payer.clone(),
            amount,
            request_hash,
            response_hash: BytesN::from_array(&env, &[0u8; 32]),
            opened_at: now,
            deadline,
            settled_at: 0,
            refund_bps: 0,
            status: Status::Open,
        };
        save_escrow(&env, &request_id, &escrow);
        Opened {
            request_id,
            payer,
            amount,
            deadline,
        }
        .publish(&env);
        Ok(true)
    }

    /// Settles a call exactly once. Returns `false` if it was already settled or expired.
    pub fn settle(
        env: Env,
        request_id: BytesN<32>,
        response_hash: BytesN<32>,
        refund_bps: u32,
    ) -> Result<bool, Error> {
        operator(&env).require_auth();
        bump_instance(&env);
        if refund_bps > MAX_BPS {
            return Err(Error::InvalidRefund);
        }
        let mut escrow = load_escrow(&env, &request_id).ok_or(Error::NotFound)?;
        if escrow.status != Status::Open {
            return Ok(false);
        }
        let refund = escrow.amount * (refund_bps as i128) / (MAX_BPS as i128);
        release(&env, &escrow, refund);
        escrow.status = Status::Settled;
        escrow.refund_bps = refund_bps;
        escrow.response_hash = response_hash.clone();
        escrow.settled_at = env.ledger().timestamp();
        save_escrow(&env, &request_id, &escrow);
        #[cfg(feature = "v2")]
        ReceiptIssued {
            request_id: request_id.clone(),
            payer: escrow.payer.clone(),
            paid: escrow.amount - refund,
            version: VERSION,
        }
        .publish(&env);
        Settled {
            request_id,
            refund_bps,
            refunded: refund,
            response_hash,
        }
        .publish(&env);
        Ok(true)
    }

    /// Anyone may expire an escrow the operator failed to settle before its deadline:
    /// the payer gets a full refund from the bond. Returns `false` if already closed.
    pub fn expire(env: Env, request_id: BytesN<32>) -> Result<bool, Error> {
        bump_instance(&env);
        let mut escrow = load_escrow(&env, &request_id).ok_or(Error::NotFound)?;
        if escrow.status != Status::Open {
            return Ok(false);
        }
        let now = env.ledger().timestamp();
        if now <= escrow.deadline {
            return Err(Error::NotExpired);
        }
        release(&env, &escrow, escrow.amount);
        escrow.status = Status::Expired;
        escrow.refund_bps = MAX_BPS;
        escrow.settled_at = now;
        save_escrow(&env, &request_id, &escrow);
        Expired {
            request_id,
            refunded: escrow.amount,
        }
        .publish(&env);
        Ok(true)
    }

    pub fn get(env: Env, request_id: BytesN<32>) -> Option<Escrow> {
        load_escrow(&env, &request_id)
    }

    pub fn stats(env: Env) -> Stats {
        let bond = read_i128(&env, &DataKey::Bond);
        let locked = read_i128(&env, &DataKey::Locked);
        Stats {
            admin: admin(&env),
            operator: operator(&env),
            token: env.storage().instance().get(&DataKey::Token).unwrap(),
            bond,
            locked,
            available: bond - locked,
        }
    }

    /// v2 only: a compact, verifiable receipt for a paid call.
    #[cfg(feature = "v2")]
    pub fn receipt(env: Env, request_id: BytesN<32>) -> Option<Receipt> {
        let escrow = load_escrow(&env, &request_id)?;
        let refunded = escrow.amount * (escrow.refund_bps as i128) / (MAX_BPS as i128);
        Some(Receipt {
            payment_tx: request_id,
            payer: escrow.payer,
            paid: escrow.amount - refunded,
            refunded,
            request_hash: escrow.request_hash,
            response_hash: escrow.response_hash,
            status: escrow.status,
            settled_at: escrow.settled_at,
        })
    }

    pub fn version(_env: Env) -> u32 {
        VERSION
    }

    /// Admin-gated in-place upgrade, the entrypoint `ctg upgrade` invokes.
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        admin(&env).require_auth();
        env.deployer().update_current_contract_wasm(new_wasm_hash);
    }
}
