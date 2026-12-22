# Device checks for OpenWorld

## What the owner controls

In **Create server** or **Server → Apply join rules**, choose any combination of TPM 2.0, Secure Boot, Block VPN and Block VM. All four default to off. Restrictions apply at admission, including rejoin, and apply to hosts too. Offline play is unchanged. There are no account penalties. Remove a restriction to reopen the room.

On the updated protected Windows client choose **Servers → Verify PC** before joining or creating a restricted room. In the server menu an owner can also verify before applying stricter rules. Read the consent dialog first. A successful check lasts five minutes on that connection. A player joining after expiry needs a new check. A player can decline and use unrestricted rooms.

## Local checks on Windows

The private verifier is a child process of the Node server. No public verification port, API token, Azure subscription or certificate-store installation is required. It runs only when a player consents. For this PC the helper, trust bundle and VPN data are in the OpenWorld/AttestQA folder under LocalAppData.

Run the following from the Unity project's Server folder in a fresh PowerShell session. The build step needs Go 1.26 and network access for pinned modules and Microsoft's signed TrustedTpm.cab. On the development PC a verified copy of Go is already under AttestQA/go/bin. Existing binaries can be tested without rebuilding.

```powershell
$qa = Join-Path $env:LOCALAPPDATA 'OpenWorld/AttestQA'
$env:PATH = "$qa/go/bin;$env:PATH"
$env:OW_PROOF_DIR = "$qa/bin"
$env:OW_VPN_DIR = "$qa/vpn"
./attestation/build.ps1
node vpn-update.js
node test-verified-entry.js
node test-official-settings.js --hardware-check
```

The final test uses temporary accounts and separate local WebSockets on one physical PC. It checks rejection of missing and altered evidence, then successful admission with fresh proof. The test enables OW_PROOF_LOCAL only in the loopback test process. Keep OW_PROOF_LOCAL off public servers. The Editor can use the helper only against an explicit loopback test lobby.

## How proof works

1. The official game accepts challenges only from the protected OpenWorld endpoint. The game server requires a verified Steam identity from its EOS worker. The server ties one verifier and fresh challenge to each requesting socket and account. It ignores self-reported hardware settings.
2. Windows creates a random temporary TPM attestation key. The helper sends the public endorsement certificate, the required intermediate certificates and the attestation key creation record. The server validates the certificate chain against a private selection of manufacturer roots from [Microsoft's signed bundle](https://learn.microsoft.com/windows-server/security/guarded-fabric-shielded-vm/guarded-fabric-install-trusted-tpm-root-certificates). Client-provided roots never become trusted.
3. [Go Attestation](https://pkg.go.dev/github.com/google/go-attestation/attest) checks the key, the endorsement challenge and the fresh PCR 7 quote. The server replays only SHA-256 Secure Boot measurements and parses their UEFI state. Unknown boot state fails the Secure Boot rule. This mode uses hardware verification even for Secure Boot alone.
4. Device data is processed in memory. The device certificate is a persistent identifier. Keep message logging and tracing disabled for these payloads. Do not expose them to room owners. The helper removes its temporary key on normal completion or a closed input pipe. A forced termination can interrupt cleanup. No durable device block is applied.

**Limitations.** Block VM currently requires the same hardware proof as TPM 2.0. It rejects an ordinary software TPM with no accepted manufacturer certificate. It cannot exclude every VM with physical hardware access or prove the game and responding TPM share a machine. Support currently requires a Windows TPM with a supported RSA-2048 endorsement certificate and a matching manufacturer chain. ECC-only devices, unsupported firmware or incomplete chains can be refused. This checks boot state at admission. It does not continuously monitor the PC or guarantee a cheat-free player.

## VPN data

The optional filter uses [X4BNet lists_vpn](https://github.com/X4BNet/lists_vpn) known VPN ranges for IPv4 and IPv6. It skips the general datacenter list. The updater downloads the lists and the source notice. No player's address is sent to a lookup service. Coverage can miss new endpoints or include shared addresses. Use the room rule as a reversible admission decision. Refresh daily with node vpn-update.js. The server reads the refreshed file hourly. Missing or week-old lists block restricted admission and disable new restrictions.

## Hosted Playtest

On Linux x64 the staged and required EAC installs build a checksum-pinned Go verifier and load the initial VPN data. The manufacturer CA files in trust/ come from the signed CAB processed by build.ps1. They contain public issuing and root certificates only. Refresh them after reviewing the signed bundle and testing sample proofs.

Render in required mode defaults to attestation/bin and attestation/bin/vpn. It downloads a fresh list daily. Verify proofReady, vpnReady and vpnPeerReady from an external /health request. The last flag only reports that the current request has consistent proxy data. Adjust OW_PROXY_HOPS if the edge topology changes. No proof or VPN rule is enabled on any room by deployment alone.

## Manual installs and testing

- Place the Linux OpenWorldProof verifier, roots.pem, issuing.pem and licenses in an administrator-controlled read-only directory. Give the executable permission to run. Point OW_PROOF_DIR at that directory. Keep EAC_MODE required. The separate HTTPS adapter is unnecessary for this mode.
- Set OW_VPN_DIR to a private data directory. On a direct host use the socket address. Behind a locked-down proxy configure OW_PROXY_HOPS only after confirming the edge layout. On Render the selected forwarded address must also match the Cloudflare client header. Verify both address families from real networks. Never trust arbitrary client headers.
- Use the protected Playtest builder to include the client helper and license notices before EAC catalog generation. Give the release a new version, sign and stage it. Test a separate Windows installation, different TPM vendors, disabled Secure Boot, VM-only hardware, denial and ordinary play, VPN and ordinary networks, reconnect, and failure recovery before enabling public rules.
- Before public use, complete privacy and security review, host isolation, certificate revocation handling, manufacturer root updates and a support path for incorrectly refused players.
