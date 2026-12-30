// Wallet connection via Reown AppKit (WalletConnect + injected wallets), the same setup and Reown project
// as the Planet Zephyros name service (src/hooks/useReownWallet.jsx in the main app).
import { useCallback, useEffect, useState } from "react";
import { ethers } from "ethers";
import { createAppKit, useAppKit, useAppKitAccount, useAppKitNetwork, useAppKitProvider, useDisconnect } from "@reown/appkit/react";
import { defineChain } from "@reown/appkit/networks";
import { EthersAdapter } from "@reown/appkit-adapter-ethers";
import { CHAIN_ID, RPC_URL, EXPLORER_BASE_URL, REOWN_PROJECT_ID } from "./config.js";
import { walletChainId, switchWalletToElectroneum as switchWallet } from "./walletChain.js";

export const electroneum = defineChain({
  id: CHAIN_ID,
  caipNetworkId: `eip155:${CHAIN_ID}`,
  chainNamespace: "eip155",
  name: CHAIN_ID === 52014 ? "Electroneum Mainnet" : "Electroneum Testnet",
  nativeCurrency: { name: "Electroneum", symbol: "ETN", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "Electroneum Explorer", url: EXPLORER_BASE_URL } },
});

// Zypto, MetaMask, SafePal first — same featured order as the name service (many Electroneum users
// reach these sites through Zypto's in-app browser).
const FEATURED_WALLET_IDS = [
  "482779b01ffd93b70c1f62e7905658ca1a6b02799f498b07cce423f7841aed75",
  "c57ca95b47569778a828d19178114f4db188b89b763c899ba0be274e97267d96",
  "0b415a746fb9ee99cce155c2ceca0c6f6061b1dbca2d722b3ba16381d0562150",
];

createAppKit({
  adapters: [new EthersAdapter()],
  networks: [electroneum],
  defaultNetwork: electroneum,
  projectId: REOWN_PROJECT_ID,
  metadata: {
    name: "Core Clash",
    description: "Battle your Planet Zephyros NFTs for CORE and CLUB.",
    url: window.location.origin,
    icons: [`${window.location.origin}/favicon.png`],
  },
  featuredWalletIds: FEATURED_WALLET_IDS,
  features: { analytics: false, email: false, socials: false, swaps: false, onramp: false },
  themeMode: "dark",
  themeVariables: { "--w3m-accent": "#18bb1a" },
});

/** Read-only provider for chain reads (balances, allowances) — never the wallet's. */
export const readProvider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true, batchMaxCount: 1 });

export function useWallet() {
  const { open } = useAppKit();
  const { address, isConnected } = useAppKitAccount();
  const { chainId, switchNetwork } = useAppKitNetwork();
  const { walletProvider } = useAppKitProvider("eip155");
  const { disconnect } = useDisconnect();

  // The wallet's real chain, kept current from its chainChanged event (falls back to AppKit's value
  // until the wallet answers).
  const [walletChain, setWalletChain] = useState(null);
  useEffect(() => {
    if (!walletProvider || !isConnected) { setWalletChain(null); return undefined; }
    let live = true;
    walletChainId(walletProvider).then((id) => live && setWalletChain(id)).catch(() => {});
    const onChain = (hex) => { try { setWalletChain(Number(BigInt(hex))); } catch { /* ignore */ } };
    walletProvider.on?.("chainChanged", onChain);
    return () => { live = false; walletProvider.removeListener?.("chainChanged", onChain); };
  }, [walletProvider, isConnected]);
  const currentChain = walletChain ?? (chainId != null ? Number(chainId) : null);
  const wrongNetwork = isConnected && currentChain != null && currentChain !== CHAIN_ID;

  // Every transaction goes through here, so this is where the wallet's real chain is checked: ask the
  // wallet (not AppKit), switch it if needed, then confirm it actually moved before handing out a signer.
  const getSigner = useCallback(async () => {
    if (!walletProvider) throw new Error("Connect your wallet first");
    if ((await walletChainId(walletProvider)) !== CHAIN_ID) {
      try {
        await switchWallet(walletProvider, electroneum);
      } catch (e) {
        if (e?.code === 4001) throw new Error("Switch your wallet to Electroneum to continue.");
        throw e;
      }
      if ((await walletChainId(walletProvider)) !== CHAIN_ID) {
        throw new Error("Your wallet is still on another network. Switch it to Electroneum and try again.");
      }
    }
    const provider = new ethers.BrowserProvider(walletProvider, "any");
    const { chainId: actual } = await provider.getNetwork();
    if (Number(actual) !== CHAIN_ID) throw new Error("Your wallet is on another network. Switch it to Electroneum and try again.");
    return provider.getSigner();
  }, [walletProvider]);

  return {
    address: isConnected && address ? ethers.getAddress(address) : null,
    isConnected: !!(isConnected && address),
    wrongNetwork,
    connect: () => open(),
    openAccount: () => open({ view: "Account" }),
    switchToElectroneum: () =>
      Promise.resolve(walletProvider ? switchWallet(walletProvider, electroneum) : switchNetwork(electroneum)).catch(() => {}),
    disconnect,
    getSigner,
  };
}
