import "./caatinga-polyfills.js";
export { Client } from "./client.js";
export * from "./types.js";

export const networks = {
  testnet: {
    networkPassphrase: "Test SDF Network ; September 2015",
    contractId: "CCUXZJR6KUWIE6CFYAIE4CUE74BXX7RERSHQCDAILL7C5MMJV6ATF7PM",
  },
} as const;