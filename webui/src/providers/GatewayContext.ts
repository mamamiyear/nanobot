import { createContext, useContext } from "react";
import type { NanobotClientOptions } from "@/lib/nanobot-client";

export const GatewayContext = createContext<NanobotClientOptions["gateway"]>(undefined);

export function useGateway() {
  return useContext(GatewayContext);
}
