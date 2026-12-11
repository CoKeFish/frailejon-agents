import "./caatinga-polyfills.js";
export { Client } from "./client.js";
export * from "./types.js";

export const networks = {
  testnet: {
    networkPassphrase: "Test SDF Network ; September 2015",
    contractId: "CDJSB3SJDQUGFZFYPJRRASZKUK6YYCZTEDFF3RIHJL3PV7BKE6GTI4PI",
  },
} as const;