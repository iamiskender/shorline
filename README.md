# Shorline

Quantum-risk scanner for smart contracts. It finds the exposed admin keys behind a contract and suggests what to replace first.

**Live:** https://iamiskender.github.io/shorline/

**Report:** [Who controls the verified contracts on QMS Testnet?](https://iamiskender.github.io/shorline/report.html)

## Why

A wallet publishes its public key the first time it sends a transaction. A large enough quantum computer could use Shor's algorithm to turn that public key into the private key. No public machine can do this today, but replacing the keys behind a protocol takes time.

Wallet checkers look at one user. Shorline looks at contracts, because one exposed admin key can put every user of a protocol at risk.

## What it checks

- Owners, proxy admins and upgrade beacons (EIP-1967, plus older zos proxies)
- Role admins, when the contract can list them
- Safe-style multisigs, including each signer and the threshold
- Admin contracts, followed up to four levels deep
- Whether each controlling wallet has already published its public key
- Common functions that rely on ECDSA signatures, such as `permit`

The main number is **exposed keys needed**: the smallest number of already published keys that lead to an admin role.

Networks: QMS Testnet, Base and Ethereum.

## Run it

Open `index.html` in a browser. There is no build step, no backend and no wallet connection. Open `tests.html` to run the tests.

To link to a scan, use `#network/address`, for example `#qms/0x59Ca63b6C1e0B42377edB27d93AA9c1a211f1cb1`.

## Limits

- This is an early version and not a security audit.
- An `owner` can be powerful or almost powerless. Shorline does not judge what the role can do.
- Admin functions such as `governor()`, `admin()` or `feeToSetter()` are not read yet.
- Custom access control, and roles that cannot be listed onchain, can be missed. The report says so when it detects this.
- "Not exposed" covers one chain only. The same key may have been used on another chain or to sign a message offchain.
- Signature functions are found by looking for their selectors in bytecode, so false matches are possible.
- If an RPC request fails, the scan stops instead of showing a partial result.

## Plan

- Use the QMS `finalized` block for scans, so results do not change after a reorg
- A command-line version for CI
- Monitoring that alerts when a new key gains control or becomes exposed
- Guided moves to post-quantum accounts, once QMS supports them

## License

MIT
