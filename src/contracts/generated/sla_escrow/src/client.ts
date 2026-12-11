import {Escrow, Stats, Receipt, ContractEvent} from './types.js';
import {Result, Spec, AssembledTransaction, Client as ContractClient, ClientOptions as ContractClientOptions, MethodOptions, ExternalExecutableRef} from '@stellar/stellar-sdk/contract';
import {Address, xdr} from '@stellar/stellar-sdk';

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- intentional: Client is both the typed interface and the ContractClient subclass that dispatches its methods via Proxy.
export interface Client {
  get(args: { request_id: Uint8Array }, options?: MethodOptions): Promise<AssembledTransaction<Escrow | null>>;
  /**
   * Opens the guarantee for one paid call. Idempotent: returns `false` if
   * `request_id` (the x402 settlement tx hash) was already opened.
   */
  open(args: { request_id: Uint8Array; payer: string | Address; amount: bigint; request_hash: Uint8Array; deadline: bigint }, options?: MethodOptions): Promise<AssembledTransaction<Result<boolean, Error>>>;
  stats(options?: MethodOptions): Promise<AssembledTransaction<Stats>>;
  /**
   * Anyone may expire an escrow the operator failed to settle before its deadline:
   * the payer gets a full refund from the bond. Returns `false` if already closed.
   */
  expire(args: { request_id: Uint8Array }, options?: MethodOptions): Promise<AssembledTransaction<Result<boolean, Error>>>;
  /**
   * Settles a call exactly once. Returns `false` if it was already settled or expired.
   */
  settle(args: { request_id: Uint8Array; response_hash: Uint8Array; refund_bps: number }, options?: MethodOptions): Promise<AssembledTransaction<Result<boolean, Error>>>;
  /**
   * v2 only: a compact, verifiable receipt for a paid call.
   */
  receipt(args: { request_id: Uint8Array }, options?: MethodOptions): Promise<AssembledTransaction<Receipt | null>>;
  /**
   * Admin-gated in-place upgrade, the entrypoint `ctg upgrade` invokes.
   */
  upgrade(args: { new_wasm_hash: Uint8Array }, options?: MethodOptions): Promise<AssembledTransaction<void>>;
  version(options?: MethodOptions): Promise<AssembledTransaction<number>>;
  /**
   * Anyone (normally the provider) adds funds to the guarantee bond.
   */
  deposit_bond(args: { from: string | Address; amount: bigint }, options?: MethodOptions): Promise<AssembledTransaction<Result<bigint, Error>>>;
  /**
   * Admin sets the service account allowed to open and settle escrows.
   */
  set_operator(args: { operator: string | Address }, options?: MethodOptions): Promise<AssembledTransaction<void>>;
  /**
   * Admin withdraws bond that is not locked by open escrows.
   */
  withdraw_bond(args: { to: string | Address; amount: bigint }, options?: MethodOptions): Promise<AssembledTransaction<Result<bigint, Error>>>;
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- intentional: Client is both the typed interface and the ContractClient subclass that dispatches its methods via Proxy.
export class Client extends ContractClient {
  constructor(public readonly options: ContractClientOptions) {
    super(
      new Spec(["AAAABAAAAAAAAAAAAAAABUVycm9yAAAAAAAABgAAAAAAAAANSW52YWxpZEFtb3VudAAAAAAAAAEAAAAAAAAAEEluc3VmZmljaWVudEJvbmQAAAACAAAAAAAAAAhOb3RGb3VuZAAAAAMAAAAAAAAACk5vdEV4cGlyZWQAAAAAAAQAAAAAAAAADUludmFsaWRSZWZ1bmQAAAAAAAAFAAAAAAAAAA9JbnZhbGlkRGVhZGxpbmUAAAAABg==", "AAAAAQAAAAAAAAAAAAAABVN0YXRzAAAAAAAABgAAAAAAAAAFYWRtaW4AAAAAAAATAAAAAAAAAAlhdmFpbGFibGUAAAAAAAALAAAAAAAAAARib25kAAAACwAAAAAAAAAGbG9ja2VkAAAAAAALAAAAAAAAAAhvcGVyYXRvcgAAABMAAAAAAAAABXRva2VuAAAAAAAAEw==", "AAAAAQAAAAAAAAAAAAAABkVzY3JvdwAAAAAACQAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAhkZWFkbGluZQAAAAYAAAAAAAAACW9wZW5lZF9hdAAAAAAAAAYAAAAAAAAABXBheWVyAAAAAAAAEwAAAAAAAAAKcmVmdW5kX2JwcwAAAAAABAAAAAAAAAAMcmVxdWVzdF9oYXNoAAAD7gAAACAAAAAAAAAADXJlc3BvbnNlX2hhc2gAAAAAAAPuAAAAIAAAAAAAAAAKc2V0dGxlZF9hdAAAAAAABgAAAAAAAAAGc3RhdHVzAAAAAAfQAAAABlN0YXR1cwAA", "AAAAAwAAAAAAAAAAAAAABlN0YXR1cwAAAAAAAwAAAAAAAAAET3BlbgAAAAAAAAAAAAAAB1NldHRsZWQAAAAAAQAAAAAAAAAHRXhwaXJlZAAAAAAC", "AAAAAAAAAAAAAAADZ2V0AAAAAAEAAAAAAAAACnJlcXVlc3RfaWQAAAAAA+4AAAAgAAAAAQAAA+gAAAfQAAAABkVzY3JvdwAA", "AAAABQAAAAAAAAAAAAAABk9wZW5lZAAAAAAAAQAAAAZvcGVuZWQAAAAAAAQAAAAAAAAACnJlcXVlc3RfaWQAAAAAA+4AAAAgAAAAAQAAAAAAAAAFcGF5ZXIAAAAAAAATAAAAAAAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAAAAAAIZGVhZGxpbmUAAAAGAAAAAAAAAAI=", "AAAAAQAAAAAAAAAAAAAAB1JlY2VpcHQAAAAACAAAAAAAAAAEcGFpZAAAAAsAAAAAAAAABXBheWVyAAAAAAAAEwAAAAAAAAAKcGF5bWVudF90eAAAAAAD7gAAACAAAAAAAAAACHJlZnVuZGVkAAAACwAAAAAAAAAMcmVxdWVzdF9oYXNoAAAD7gAAACAAAAAAAAAADXJlc3BvbnNlX2hhc2gAAAAAAAPuAAAAIAAAAAAAAAAKc2V0dGxlZF9hdAAAAAAABgAAAAAAAAAGc3RhdHVzAAAAAAfQAAAABlN0YXR1cwAA", "AAAAAAAAAIRPcGVucyB0aGUgZ3VhcmFudGVlIGZvciBvbmUgcGFpZCBjYWxsLiBJZGVtcG90ZW50OiByZXR1cm5zIGBmYWxzZWAgaWYKYHJlcXVlc3RfaWRgICh0aGUgeDQwMiBzZXR0bGVtZW50IHR4IGhhc2gpIHdhcyBhbHJlYWR5IG9wZW5lZC4AAAAEb3BlbgAAAAUAAAAAAAAACnJlcXVlc3RfaWQAAAAAA+4AAAAgAAAAAAAAAAVwYXllcgAAAAAAABMAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAMcmVxdWVzdF9oYXNoAAAD7gAAACAAAAAAAAAACGRlYWRsaW5lAAAABgAAAAEAAAPpAAAAAQAAAAM=", "AAAABQAAAAAAAAAAAAAAB0V4cGlyZWQAAAAAAQAAAAdleHBpcmVkAAAAAAIAAAAAAAAACnJlcXVlc3RfaWQAAAAAA+4AAAAgAAAAAQAAAAAAAAAIcmVmdW5kZWQAAAALAAAAAAAAAAI=", "AAAABQAAAAAAAAAAAAAAB1NldHRsZWQAAAAAAQAAAAdzZXR0bGVkAAAAAAQAAAAAAAAACnJlcXVlc3RfaWQAAAAAA+4AAAAgAAAAAQAAAAAAAAAKcmVmdW5kX2JwcwAAAAAABAAAAAAAAAAAAAAACHJlZnVuZGVkAAAACwAAAAAAAAAAAAAADXJlc3BvbnNlX2hhc2gAAAAAAAPuAAAAIAAAAAAAAAAC", "AAAAAAAAAAAAAAAFc3RhdHMAAAAAAAAAAAAAAQAAB9AAAAAFU3RhdHMAAAA=", "AAAAAAAAAJ1BbnlvbmUgbWF5IGV4cGlyZSBhbiBlc2Nyb3cgdGhlIG9wZXJhdG9yIGZhaWxlZCB0byBzZXR0bGUgYmVmb3JlIGl0cyBkZWFkbGluZToKdGhlIHBheWVyIGdldHMgYSBmdWxsIHJlZnVuZCBmcm9tIHRoZSBib25kLiBSZXR1cm5zIGBmYWxzZWAgaWYgYWxyZWFkeSBjbG9zZWQuAAAAAAAABmV4cGlyZQAAAAAAAQAAAAAAAAAKcmVxdWVzdF9pZAAAAAAD7gAAACAAAAABAAAD6QAAAAEAAAAD", "AAAAAAAAAFJTZXR0bGVzIGEgY2FsbCBleGFjdGx5IG9uY2UuIFJldHVybnMgYGZhbHNlYCBpZiBpdCB3YXMgYWxyZWFkeSBzZXR0bGVkIG9yIGV4cGlyZWQuAAAAAAAGc2V0dGxlAAAAAAADAAAAAAAAAApyZXF1ZXN0X2lkAAAAAAPuAAAAIAAAAAAAAAANcmVzcG9uc2VfaGFzaAAAAAAAA+4AAAAgAAAAAAAAAApyZWZ1bmRfYnBzAAAAAAAEAAAAAQAAA+kAAAABAAAAAw==", "AAAAAAAAADd2MiBvbmx5OiBhIGNvbXBhY3QsIHZlcmlmaWFibGUgcmVjZWlwdCBmb3IgYSBwYWlkIGNhbGwuAAAAAAdyZWNlaXB0AAAAAAEAAAAAAAAACnJlcXVlc3RfaWQAAAAAA+4AAAAgAAAAAQAAA+gAAAfQAAAAB1JlY2VpcHQA", "AAAAAAAAAENBZG1pbi1nYXRlZCBpbi1wbGFjZSB1cGdyYWRlLCB0aGUgZW50cnlwb2ludCBgY3RnIHVwZ3JhZGVgIGludm9rZXMuAAAAAAd1cGdyYWRlAAAAAAEAAAAAAAAADW5ld193YXNtX2hhc2gAAAAAAAPuAAAAIAAAAAA=", "AAAAAAAAAAAAAAAHdmVyc2lvbgAAAAAAAAAAAQAAAAQ=", "AAAABQAAAAAAAAAAAAAADVJlY2VpcHRJc3N1ZWQAAAAAAAABAAAADnJlY2VpcHRfaXNzdWVkAAAAAAAEAAAAAAAAAApyZXF1ZXN0X2lkAAAAAAPuAAAAIAAAAAEAAAAAAAAABXBheWVyAAAAAAAAEwAAAAAAAAAAAAAABHBhaWQAAAALAAAAAAAAAAAAAAAHdmVyc2lvbgAAAAAEAAAAAAAAAAI=", "AAAAAAAAAEBBbnlvbmUgKG5vcm1hbGx5IHRoZSBwcm92aWRlcikgYWRkcyBmdW5kcyB0byB0aGUgZ3VhcmFudGVlIGJvbmQuAAAADGRlcG9zaXRfYm9uZAAAAAIAAAAAAAAABGZyb20AAAATAAAAAAAAAAZhbW91bnQAAAAAAAsAAAABAAAD6QAAAAsAAAAD", "AAAAAAAAAEJBZG1pbiBzZXRzIHRoZSBzZXJ2aWNlIGFjY291bnQgYWxsb3dlZCB0byBvcGVuIGFuZCBzZXR0bGUgZXNjcm93cy4AAAAAAAxzZXRfb3BlcmF0b3IAAAABAAAAAAAAAAhvcGVyYXRvcgAAABMAAAAA", "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAFdG9rZW4AAAAAAAATAAAAAA==", "AAAAAAAAADhBZG1pbiB3aXRoZHJhd3MgYm9uZCB0aGF0IGlzIG5vdCBsb2NrZWQgYnkgb3BlbiBlc2Nyb3dzLgAAAA13aXRoZHJhd19ib25kAAAAAAAAAgAAAAAAAAACdG8AAAAAABMAAAAAAAAABmFtb3VudAAAAAAACwAAAAEAAAPpAAAACwAAAAM="]),
      options
    );
  }

   static deploy<T = Client>(args: { admin: string | Address; token: string | Address }, options: MethodOptions & Omit<ContractClientOptions, 'contractId'> & { salt?: Uint8Array; address?: string; } & ({ wasmHash: Uint8Array | string; format?: "hex" | "base64"; externalRef?: never; } | { externalRef: ExternalExecutableRef; wasmHash?: never; format?: never; })): Promise<AssembledTransaction<T>> {
    return ContractClient.deploy(args, options);
  }
  public readonly fromJson = {
    get : this.txFromJson<Escrow | null>,  open : this.txFromJson<Result<boolean, Error>>,  stats : this.txFromJson<Stats>,  expire : this.txFromJson<Result<boolean, Error>>,  settle : this.txFromJson<Result<boolean, Error>>,  receipt : this.txFromJson<Receipt | null>,  upgrade : this.txFromJson<void>,  version : this.txFromJson<number>,  deposit_bond : this.txFromJson<Result<bigint, Error>>,  set_operator : this.txFromJson<void>,  withdraw_bond : this.txFromJson<Result<bigint, Error>>
  };

  /** @deprecated Use fromJson instead. */
  public readonly fromJSON = this.fromJson;

  /**
   * Parse a raw contract event (topics + data) into a typed {@link ContractEvent}.
   */
  parseEvent(topics: xdr.ScVal[] | string[], data: xdr.ScVal | string): ContractEvent | undefined {
    return this.spec.parseEvent(topics, data) as ContractEvent | undefined;
  }
  /**
   * Build a topics filter row for the "Opened" event, for use in `Api.EventFilter.topics` when calling `server.getEvents`. Omitted fields match any value.
   */
  openedEventFilter(topicValues?: { request_id?: Uint8Array }): string[] {
    return this.spec.eventTopicFilter("Opened", topicValues);
  }
  /**
   * Build a topics filter row for the "Expired" event, for use in `Api.EventFilter.topics` when calling `server.getEvents`. Omitted fields match any value.
   */
  expiredEventFilter(topicValues?: { request_id?: Uint8Array }): string[] {
    return this.spec.eventTopicFilter("Expired", topicValues);
  }
  /**
   * Build a topics filter row for the "Settled" event, for use in `Api.EventFilter.topics` when calling `server.getEvents`. Omitted fields match any value.
   */
  settledEventFilter(topicValues?: { request_id?: Uint8Array }): string[] {
    return this.spec.eventTopicFilter("Settled", topicValues);
  }
  /**
   * Build a topics filter row for the "ReceiptIssued" event, for use in `Api.EventFilter.topics` when calling `server.getEvents`. Omitted fields match any value.
   */
  receiptIssuedEventFilter(topicValues?: { request_id?: Uint8Array }): string[] {
    return this.spec.eventTopicFilter("ReceiptIssued", topicValues);
  }
}