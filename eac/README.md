# Windows Playtest protection

The official server starts one private EOS dedicated verifier. The Node process owns the WebSocket, account and game. The child accepts only bounded messages on standard input. The server verifies the Steam identity from EOS Connect against the account link and the Playtest license before registering the player. A session can enter the lobby only after remote authentication. Loss of the verifier or an integrity failure disconnects protected players. This code does not issue bans.

## Rollout

* Leave EAC_MODE unset or off for community servers. These installs skip the SDK download.
* For the official Linux x64 service set EOS_SERVER_ID and EOS_SERVER_SECRET in the host's private environment. Use the dedicated server client for the Live deployment. Never copy a signing key, server secret or Steam publisher key into the game or repository. Keep the existing Steam and account service configuration.
* Set EAC_MODE to staged at build and runtime. Run npm ci, then npm start. The install step verifies the two pinned dependencies and builds the verifier. The system needs curl, tar and Linux x64 runtime libraries. Check /health for eac.ready and eac.mode. Staged mode deliberately allows legacy clients, so it does not enforce protection for everyone.
* Test the protected Windows Playtest through Steam, including account linking, world entry, disconnect and reconnect. Verify that testers can download and start the protected default build before switching EAC_MODE to required. That switch also blocks guests, older releases and the Unity editor on this server.
* In required mode a failed verifier makes /health return 503. Restore the last known working protected deployment if the verifier fails. If reverting to a legacy Playtest, restore staged mode first and verify readiness before changing Steam. Never silently disable protection on worker failure.

## Checks

Run node test-eac.js for the protocol and ownership cases. Run npm test with EAC_MODE unset for gameplay regression tests. CI separately builds the Linux verifier without production credentials. Never log proofs, server credentials or Steam account IDs.
