import { config } from "./config.js";

export interface UpstreamRoute {
  /** Path prefix on this gateway, e.g. "/openclaw". Stripped before forwarding. */
  prefix: string;
  /** Base URL of the upstream service, e.g. "http://127.0.0.1:18789". */
  target: string;
  /** Extra headers to inject on the way upstream (e.g. an upstream's own auth token). */
  injectHeaders?: () => Record<string, string>;
}

export const routes: UpstreamRoute[] = [
  {
    prefix: "/openclaw",
    target: config.OPENCLAW_GATEWAY_URL,
    injectHeaders: () =>
      config.OPENCLAW_GATEWAY_TOKEN
        ? { Authorization: `Bearer ${config.OPENCLAW_GATEWAY_TOKEN}` }
        : ({} as Record<string, string>),
  },
  // Add more upstream services here as you stand them up, e.g.:
  // {
  //   prefix: "/myservice",
  //   target: "http://127.0.0.1:3000",
  // },
];
