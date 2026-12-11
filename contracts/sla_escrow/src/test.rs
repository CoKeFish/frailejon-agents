extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env,
};

struct Setup<'a> {
    env: Env,
    client: SlaEscrowClient<'a>,
    token: TokenClient<'a>,
    provider: Address,
    payer: Address,
    admin: Address,
}

fn setup() -> Setup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let admin = Address::generate(&env);
    let operator = Address::generate(&env);
    let provider = Address::generate(&env);
    let payer = Address::generate(&env);
    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    StellarAssetClient::new(&env, &sac.address()).mint(&provider, &1_000_000);
    let id = env.register(SlaEscrow, (admin.clone(), sac.address()));
    let client = SlaEscrowClient::new(&env, &id);
    client.set_operator(&operator);
    client.deposit_bond(&provider, &500_000);
    let token = TokenClient::new(&env, &sac.address());
    Setup {
        env,
        client,
        token,
        provider,
        payer,
        admin,
    }
}

fn id(env: &Env, n: u8) -> BytesN<32> {
    BytesN::from_array(env, &[n; 32])
}

#[test]
fn open_then_settle_without_refund() {
    let s = setup();
    assert!(s.client.open(&id(&s.env, 1), &s.payer, &100_000, &id(&s.env, 9), &2_000));
    let st = s.client.stats();
    assert_eq!((st.bond, st.locked, st.available), (500_000, 100_000, 400_000));
    assert!(s.client.settle(&id(&s.env, 1), &id(&s.env, 7), &0));
    let e = s.client.get(&id(&s.env, 1)).unwrap();
    assert_eq!(e.status, Status::Settled);
    assert_eq!(e.response_hash, id(&s.env, 7));
    assert_eq!(s.client.stats().locked, 0);
    assert_eq!(s.token.balance(&s.payer), 0);
}

#[test]
fn partial_refund_is_paid_from_the_bond() {
    let s = setup();
    s.client.open(&id(&s.env, 1), &s.payer, &100_000, &id(&s.env, 9), &2_000);
    s.client.settle(&id(&s.env, 1), &id(&s.env, 7), &2_500);
    assert_eq!(s.token.balance(&s.payer), 25_000);
    let st = s.client.stats();
    assert_eq!((st.bond, st.locked), (475_000, 0));
}

#[test]
fn open_and_settle_are_idempotent() {
    let s = setup();
    assert!(s.client.open(&id(&s.env, 1), &s.payer, &100_000, &id(&s.env, 9), &2_000));
    assert!(!s.client.open(&id(&s.env, 1), &s.payer, &100_000, &id(&s.env, 9), &2_000));
    assert_eq!(s.client.stats().locked, 100_000);
    assert!(s.client.settle(&id(&s.env, 1), &id(&s.env, 7), &10_000));
    assert!(!s.client.settle(&id(&s.env, 1), &id(&s.env, 7), &10_000));
    assert_eq!(s.token.balance(&s.payer), 100_000);
}

#[test]
fn open_fails_without_enough_bond() {
    let s = setup();
    let r = s
        .client
        .try_open(&id(&s.env, 1), &s.payer, &600_000, &id(&s.env, 9), &2_000);
    assert_eq!(r, Err(Ok(Error::InsufficientBond)));
}

#[test]
fn expire_refunds_only_after_the_deadline() {
    let s = setup();
    s.client.open(&id(&s.env, 1), &s.payer, &100_000, &id(&s.env, 9), &2_000);
    assert_eq!(s.client.try_expire(&id(&s.env, 1)), Err(Ok(Error::NotExpired)));
    s.env.ledger().set_timestamp(2_001);
    assert!(s.client.expire(&id(&s.env, 1)));
    assert_eq!(s.token.balance(&s.payer), 100_000);
    assert_eq!(s.client.get(&id(&s.env, 1)).unwrap().status, Status::Expired);
    // A late settle cannot pay twice.
    assert!(!s.client.settle(&id(&s.env, 1), &id(&s.env, 7), &10_000));
    assert!(!s.client.expire(&id(&s.env, 1)));
    assert_eq!(s.token.balance(&s.payer), 100_000);
}

#[test]
fn settle_rejects_unknown_ids_and_bad_refunds() {
    let s = setup();
    assert_eq!(
        s.client.try_settle(&id(&s.env, 3), &id(&s.env, 7), &0),
        Err(Ok(Error::NotFound))
    );
    s.client.open(&id(&s.env, 1), &s.payer, &100_000, &id(&s.env, 9), &2_000);
    assert_eq!(
        s.client.try_settle(&id(&s.env, 1), &id(&s.env, 7), &10_001),
        Err(Ok(Error::InvalidRefund))
    );
}

#[test]
fn withdraw_cannot_touch_locked_bond() {
    let s = setup();
    s.client.open(&id(&s.env, 1), &s.payer, &100_000, &id(&s.env, 9), &2_000);
    assert_eq!(
        s.client.try_withdraw_bond(&s.provider, &400_001),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(s.client.withdraw_bond(&s.provider, &400_000), 100_000);
}

#[test]
fn only_operator_can_open() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let cid = env.register(SlaEscrow, (admin, sac.address()));
    let client = SlaEscrowClient::new(&env, &cid);
    let payer = Address::generate(&env);
    // No auths mocked: operator signature missing.
    let r = client.try_open(&id(&env, 1), &payer, &1, &id(&env, 9), &10);
    assert!(r.is_err());
}

#[test]
fn upgrade_requires_admin() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let cid = env.register(SlaEscrow, (admin, sac.address()));
    let client = SlaEscrowClient::new(&env, &cid);
    // No auths mocked: the admin signature is missing, so the upgrade is rejected.
    assert!(client.try_upgrade(&id(&env, 5)).is_err());
}

#[test]
fn version_matches_feature() {
    let s = setup();
    #[cfg(not(feature = "v2"))]
    assert_eq!(s.client.version(), 1);
    #[cfg(feature = "v2")]
    assert_eq!(s.client.version(), 2);
}

#[cfg(feature = "v2")]
#[test]
fn v2_receipt_reports_paid_and_refunded() {
    let s = setup();
    s.client.open(&id(&s.env, 1), &s.payer, &100_000, &id(&s.env, 9), &2_000);
    s.client.settle(&id(&s.env, 1), &id(&s.env, 7), &2_500);
    let r = s.client.receipt(&id(&s.env, 1)).unwrap();
    assert_eq!((r.paid, r.refunded), (75_000, 25_000));
    assert_eq!(r.response_hash, id(&s.env, 7));
}
