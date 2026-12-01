/**
 * The control-plane client lives in `@open-inspect/shared/control-plane-client`, shared with the
 * `oi` CLI. Re-exported here so this server's modules keep importing it from `./client`.
 */

export { ControlPlaneClient, ControlPlaneError } from "@open-inspect/shared/control-plane-client";
