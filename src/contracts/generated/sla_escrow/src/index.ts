import "./caatinga-polyfills.js";
export { Client } from "./client.js";
export * from "./types.js";

export const networks = {
  testnet: {
    networkPassphrase: "Test SDF Network ; September 2015",
    contractId: "CAMEKFKIEP6WTBSYGOPIEU3LWSVALUXB72N2RURQHWOVIHLVDIKKRQ7L",
  },
} as const;