/* Shorline scanner. Read-only: uses eth_getCode, eth_getStorageAt, eth_getTransactionCount and eth_call. */
(function (root) {
  'use strict';

  const CHAINS = {
    qms: { name: 'QMS Testnet', id: 19480, rpc: 'https://rpc.testnet.qms.finance', explorer: 'https://testnet.qmsscan.io' },
    base: { name: 'Base', id: 8453, rpc: 'https://base-rpc.publicnode.com', explorer: 'https://basescan.org' },
    ethereum: { name: 'Ethereum', id: 1, rpc: 'https://ethereum-rpc.publicnode.com', explorer: 'https://etherscan.io' }
  };

  const SLOT = {
    implementation: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
    admin: '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103',
    beacon: '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50',
    // Older OpenZeppelin (zos) proxies, still used by contracts such as USDC.
    legacyImplementation: '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3',
    legacyAdmin: '0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b'
  };

  const CALL = {
    owner: '0x8da5cb5b',
    getOwners: '0xa0e67e2b',
    getThreshold: '0xe75235b8',
    implementation: '0x5c60da1b',
    adminCount: '0xca15c873' + '0'.repeat(64),
    adminMember: '0x9010d07c' + '0'.repeat(64)
  };

  // Functions that make a contract depend on ECDSA signatures from its users.
  const SIGNATURE_FUNCTIONS = {
    d505accf: 'permit (ERC-2612)',
    '9fd5a6cf': 'permit with bytes signature',
    e3ee160e: 'transferWithAuthorization (ERC-3009)',
    ef55bec6: 'receiveWithAuthorization (ERC-3009)',
    '0c53c51c': 'executeMetaTransaction',
    c3cda520: 'delegateBySig'
  };
  const ROLE_SELECTOR = '91d14854'; // hasRole(bytes32,address)

  const ZERO = '0x' + '0'.repeat(40);
  const MAX_DEPTH = 4;
  const MAX_ROLE_MEMBERS = 10;

  const isAddress = (s) => /^0x[0-9a-fA-F]{40}$/.test(s);

  function wordToAddress(hex) {
    if (!hex || !/^0x0{24}[0-9a-fA-F]{40}$/.test(hex)) return null;
    return '0x' + hex.slice(26).toLowerCase();
  }

  function decodeAddressArray(hex) {
    if (!hex || hex.length < 130) return null;
    const words = hex.slice(2).match(/.{64}/g);
    if (!words || parseInt(words[0], 16) !== 32) return null;
    const n = parseInt(words[1], 16);
    if (!(n > 0 && n <= 200) || words.length < 2 + n) return null;
    const out = words.slice(2, 2 + n).map((w) => wordToAddress('0x' + w));
    return out.every(Boolean) ? out : null;
  }

  function decodeUint(hex) {
    if (!hex || !/^0x[0-9a-fA-F]{64}$/.test(hex)) return null;
    const n = BigInt(hex);
    return n <= 1000000n ? Number(n) : null;
  }

  function createRpc(url, fetchImpl) {
    const doFetch = fetchImpl || ((u, o) => root.fetch(u, o));
    let id = 0;
    let active = 0;
    const queue = [];
    const acquire = () => new Promise((resolve) => {
      if (active < 4) { active++; resolve(); } else queue.push(resolve);
    });
    const release = () => {
      const next = queue.shift();
      if (next) next(); else active--;
    };

    async function once(method, params) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      try {
        const res = await doFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
          signal: ctrl.signal
        });
        // Some nodes answer a reverted eth_call with an HTTP error and a JSON body.
        const body = await res.json().catch(() => null);
        if (!body) throw new Error('RPC returned HTTP ' + res.status);
        return body;
      } finally {
        clearTimeout(timer);
      }
    }

    return async function rpc(method, params) {
      await acquire();
      try {
        let last;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt) await new Promise((r) => setTimeout(r, 500 * attempt));
          try {
            const body = await once(method, params);
            if (!body.error) return body.result;
            const msg = String(body.error.message || '');
            // Only an execution failure means "this contract has no such function".
            // Anything else is an RPC problem and must not be read as "no admin found".
            if (method === 'eth_call' && (body.error.code === 3 || /revert|invalid opcode|opcode .* not|out of gas|stack|invalid jump|invalidfeopcode/i.test(msg))) return null;
            last = new Error(msg || 'RPC error');
          } catch (e) {
            last = e;
          }
        }
        throw new Error('RPC request failed (' + method + '): ' + last.message);
      } finally {
        release();
      }
    };
  }

  async function inspect(rpc, rawAddress, depth, seen, isRoot) {
    const address = rawAddress.toLowerCase();
    const node = { address, kind: 'contract', controllers: [], notes: [] };
    if (address === ZERO) { node.kind = 'renounced'; return node; }
    if (seen.has(address)) { node.kind = 'seen'; return node; }
    const path = new Set(seen).add(address);

    const code = await rpc('eth_getCode', [address, 'latest']);
    const delegated = /^0xef0100/i.test(code || '');
    if (!code || code === '0x' || delegated) {
      node.kind = 'wallet';
      node.delegated = delegated;
      node.nonce = parseInt(await rpc('eth_getTransactionCount', [address, 'latest']), 16);
      node.exposed = node.nonce > 0 || delegated;
      return node;
    }
    if (depth >= MAX_DEPTH) {
      node.kind = 'unresolved';
      node.notes.push('The control chain is deeper than ' + MAX_DEPTH + ' levels.');
      return node;
    }

    const call = (data, to) => rpc('eth_call', [{ to: to || address, data }, 'latest']);
    const slot = (s) => rpc('eth_getStorageAt', [address, s, 'latest']);
    const [implRaw, adminRaw, beaconRaw, oldImplRaw, oldAdminRaw, ownerRaw, ownersRaw, thresholdRaw, countRaw] = await Promise.all([
      slot(SLOT.implementation), slot(SLOT.admin), slot(SLOT.beacon),
      slot(SLOT.legacyImplementation), slot(SLOT.legacyAdmin),
      call(CALL.owner), call(CALL.getOwners), call(CALL.getThreshold), call(CALL.adminCount)
    ]);

    const add = async (role, addr) => ({ role, node: await inspect(rpc, addr, depth + 1, path, false) });

    const signers = decodeAddressArray(ownersRaw);
    const threshold = decodeUint(thresholdRaw);
    if (signers && threshold && threshold <= signers.length) {
      node.kind = 'multisig';
      node.threshold = threshold;
      node.controllers = await Promise.all(signers.map((s) => add('signer', s)));
      return node;
    }

    const pick = (a, b) => (a && a !== ZERO ? a : b);
    const impl = pick(wordToAddress(implRaw), wordToAddress(oldImplRaw));
    const admin = pick(wordToAddress(adminRaw), wordToAddress(oldAdminRaw));
    const beacon = wordToAddress(beaconRaw);
    const owner = wordToAddress(ownerRaw);
    let implementation = impl && impl !== ZERO ? impl : null;
    const found = [];
    if (owner) found.push(['owner', owner]);
    if (admin && admin !== ZERO) found.push(['proxy admin', admin]);
    if (beacon && beacon !== ZERO) {
      found.push(['upgrade beacon', beacon]);
      const viaBeacon = wordToAddress(await call(CALL.implementation, beacon));
      if (viaBeacon && viaBeacon !== ZERO) implementation = viaBeacon;
    }
    const count = decodeUint(countRaw);
    if (count) {
      const shown = Math.min(count, MAX_ROLE_MEMBERS);
      for (let i = 0; i < shown; i++) {
        const member = wordToAddress(await call(CALL.adminMember + i.toString(16).padStart(64, '0')));
        if (member) found.push(['role admin', member]);
      }
      if (count > shown) node.notes.push('Only the first ' + shown + ' of ' + count + ' role admins were checked.');
    }
    node.controllers = await Promise.all(found.map(([role, addr]) => add(role, addr)));
    node.implementation = implementation;

    const implCode = implementation ? await rpc('eth_getCode', [implementation, 'latest']) : '';
    const all = (code + implCode).toLowerCase();
    if (isRoot) {
      node.signatureFunctions = Object.keys(SIGNATURE_FUNCTIONS)
        .filter((s) => all.includes('63' + s))
        .map((s) => SIGNATURE_FUNCTIONS[s]);
    }
    if (all.includes('63' + ROLE_SELECTOR) && !count) {
      node.notes.push('Uses role-based access, but its role holders cannot be listed onchain.');
    }
    return node;
  }

  // Smallest number of exposed keys an attacker would need to take control.
  // Infinity means no path through exposed keys was found.
  function keysToBreak(node) {
    if (node.kind === 'wallet') return node.exposed ? 1 : Infinity;
    if (node.kind === 'multisig') {
      const costs = node.controllers.map((c) => keysToBreak(c.node)).sort((a, b) => a - b);
      return costs.slice(0, node.threshold).reduce((a, b) => a + b, 0);
    }
    if (node.kind === 'contract') return Math.min(Infinity, ...node.controllers.map((c) => keysToBreak(c.node)));
    return Infinity;
  }

  function walk(node, visit) {
    visit(node);
    node.controllers.forEach((c) => walk(c.node, visit));
  }

  function plan(tree, level, incomplete) {
    const steps = [];
    if (tree.kind === 'wallet') {
      steps.push(tree.exposed
        ? 'Treat this address as exposed. Plan to move its assets and admin roles to a post-quantum account once one is available and audited.'
        : 'Keep admin roles off this address until post-quantum accounts are available. A signed message shared offchain can also reveal its public key.');
      return steps;
    }
    if (level === 'critical') steps.push('Move control from the single key to a multisig whose signers have not sent transactions. This removes the single point of failure today, but it is not a permanent quantum fix.');
    if (level === 'high') steps.push('Replace exposed signers first, until fewer exposed signers remain than the threshold.');
    const upgradeable = tree.implementation || tree.controllers.some((c) => c.role === 'proxy admin' || c.role === 'upgrade beacon');
    if (upgradeable) steps.push('Put upgrades behind a timelock, so users can react if an admin key is taken.');
    if (level === 'critical' || level === 'high' || level === 'medium') steps.push('Choose an owner that can change its signature scheme later, such as a smart account, and rehearse the ownership transfer on testnet.');
    if (tree.signatureFunctions && tree.signatureFunctions.length) steps.push('Plan a replacement for ' + tree.signatureFunctions.join(', ') + '. These functions trust ECDSA signatures from users, so moving the admin key does not protect them.');
    if (incomplete || level === 'unknown') steps.push('Review access control by hand. This scan could not resolve every way the contract can be controlled.');
    return steps;
  }

  function assess(tree) {
    const wallets = new Map();
    let incomplete = false;
    walk(tree, (n) => {
      if (n.kind === 'wallet') wallets.set(n.address, n);
      if (n.kind === 'unresolved' || n.notes.length) incomplete = true;
      if (n !== tree && n.kind === 'contract' && !n.controllers.length) incomplete = true;
    });
    const keys = keysToBreak(tree);
    const renounced = tree.kind === 'contract' && tree.controllers.length > 0 && tree.controllers.every((c) => c.node.kind === 'renounced');

    let level, title;
    if (tree.kind === 'wallet') {
      level = tree.exposed ? 'high' : 'low';
      title = tree.exposed ? 'This wallet has published its public key' : 'No public key found for this wallet on this chain';
    } else if (keys === 1) {
      level = 'critical'; title = 'One exposed key leads to an admin role';
    } else if (keys < Infinity) {
      level = 'high'; title = keys + ' exposed keys together lead to an admin role';
    } else if (wallets.size) {
      level = 'medium'; title = 'No fully exposed control path found on this chain';
    } else if (renounced && !incomplete) {
      level = 'low'; title = 'Ownership is renounced';
    } else {
      level = 'unknown'; title = 'No admin key found by the standard checks';
    }
    return {
      level, title, incomplete,
      keysToBreak: keys === Infinity ? null : keys,
      walletCount: wallets.size,
      exposedCount: [...wallets.values()].filter((w) => w.exposed).length,
      plan: plan(tree, level, incomplete)
    };
  }

  async function scan(chainKey, address, rpcOverride) {
    if (!isAddress(address)) throw new Error('Enter a full address: 0x followed by 40 hex characters.');
    const rpc = rpcOverride || createRpc(CHAINS[chainKey].rpc);
    const block = parseInt(await rpc('eth_blockNumber', []), 16);
    const tree = await inspect(rpc, address, 0, new Set(), true);
    return { chain: chainKey, address: address.toLowerCase(), block, scannedAt: new Date().toISOString(), tree, result: assess(tree) };
  }

  root.Shorline = { CHAINS, SLOT, CALL, scan, assess, keysToBreak, createRpc, isAddress };
})(typeof window !== 'undefined' ? window : globalThis);
