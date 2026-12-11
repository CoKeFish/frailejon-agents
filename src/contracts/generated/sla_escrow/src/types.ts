

    /**
 * Error Enum: Error
 */
export const Error = {
  1 : { message: "InvalidAmount" },
  2 : { message: "InsufficientBond" },
  3 : { message: "NotFound" },
  4 : { message: "NotExpired" },
  5 : { message: "InvalidRefund" },
  6 : { message: "InvalidDeadline" }
}

export interface Error {
  message: string;
}

/**
 * Struct: Stats
 */
export interface Stats {
  admin: string;
  available: bigint;
  bond: bigint;
  locked: bigint;
  operator: string;
  token: string;
}

/**
 * Struct: Escrow
 */
export interface Escrow {
  amount: bigint;
  deadline: bigint;
  opened_at: bigint;
  payer: string;
  refund_bps: number;
  request_hash: Uint8Array;
  response_hash: Uint8Array;
  settled_at: bigint;
  status: Status;
}

/**
 * Enum: Status
 */
export enum Status {
  /**
   * Enum Case: Open
   */
  Open = 0,
  /**
   * Enum Case: Settled
   */
  Settled = 1,
  /**
   * Enum Case: Expired
   */
  Expired = 2
}

/**
 * Event: Opened
 */
export interface OpenedEvent {
  name: "Opened";
  data: {
    request_id: Uint8Array;
    payer?: string;
    amount?: bigint;
    deadline?: bigint;
  };
}

/**
 * Event: Expired
 */
export interface ExpiredEvent {
  name: "Expired";
  data: {
    request_id: Uint8Array;
    refunded?: bigint;
  };
}

/**
 * Event: Settled
 */
export interface SettledEvent {
  name: "Settled";
  data: {
    request_id: Uint8Array;
    refund_bps?: number;
    refunded?: bigint;
    response_hash?: Uint8Array;
  };
}
    export type ContractEvent = OpenedEvent | ExpiredEvent | SettledEvent;
    