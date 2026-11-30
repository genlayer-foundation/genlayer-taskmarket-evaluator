// Bradbury Phase 2 and Phase 3 share chain ID 4221 and the same genesis.
const chain = "0x107d";
const genesis = "0x17d89764d4f4f963158fc4c5e8f2cb670c2837740b35f37081c12860c3df97e4";
const consensus = "0x0f4f0e05475723790e4a2ed0598370783c300926";
const data = "0x2247b85b7ca7fb1fea990b4afab4328d9c597f28";
const manager = "0x0192c6c9482251790965b7136352b26234d81d79";
const signers = {
  "tempo-testnet": "0xc8ddec88b7062374df73f20bfdb2287cb027ae01",
  "tempo-mainnet": "0xbcbd6e1a10b89a24459786fa12d7d3e4db852c22",
};
const creationEvents = [
  "0x8620e7f03a280a3d2aa84bd41ba19524c2d7f1dbfa9d79cb81877b0f8c963f9b",
  "0xdab9102861c7483a187584d6371d88316f005af507982ccf95c110879f3ed5a5",
];
const address = /^0x[a-f0-9]{40}$/i;
const hash = /^0x[a-f0-9]{64}$/i;
const decimal = /^(?:0|[1-9]\d{0,77})$/;
const word = v => BigInt(v).toString(16).padStart(64, "0");
const quantity = v => "0x" + BigInt(v).toString(16);
const sessions = new Map();

export function testGen(wei) {
  const amount = BigInt(wei).toString().padStart(19, "0");
  const fraction = amount.slice(-18).replace(/0+$/, "");
  return amount.slice(0, -18) + (fraction ? "." + fraction : "") + " test GEN";
}

export function appealCalldata(tx, decision) {
  if (!hash.test(tx) || !decimal.test(decision) || BigInt(decision) <= 0n || BigInt(decision) >= 2n ** 256n)
    throw Error("Invalid Bradbury ruling or decision.");
  // topUpAndSubmitAppeal(bytes32,uint256,FeesDistribution), exactly the SDK 2.1
  // empty distribution: ten tuple fields, rotations at index six, rotations=[0].
  const schedule = [0,0,0,0,0,0,10 * 32,0,0,0,1,0];
  return "0x6c33e486" + tx.slice(2) + word(decision) + word(3 * 32) + schedule.map(word).join("");
}

function eligible(m) {
  return m.bradburyPhase === 3 && !m.refreshPending && !m.quoteStale && m.quote && hash.test(m.tx) &&
    ["Accepted","Undetermined","Validators timeout","Leader timeout"].includes(m.status) &&
    decimal.test(m.decision) && Number.isSafeInteger(m.deadline) &&
    decimal.test(m.quote.bond) && decimal.test(m.quote.funding);
}

export async function challenge(provider, m, network, stillCurrent) {
  const check = () => {
    if (!eligible(m) || Date.now() >= m.deadline * 1000 || !stillCurrent())
      throw Error("The displayed decision or appeal window has changed. Check the current case.");
  };
  check();
  if (!Object.hasOwn(signers,network) || !hash.test(m.evmTx)) throw Error("The deployment identity is unavailable for wallet verification.");
  const rpc = (method, params=[]) => provider.request({method, params});
  const onBradbury = async () => {
    if (BigInt(await rpc("eth_chainId")) !== BigInt(chain)) throw Error("Switch the wallet to Bradbury testnet.");
  };
  if (BigInt(await rpc("eth_chainId")) !== BigInt(chain))
    await rpc("wallet_switchEthereumChain", [{chainId:chain}]);
  await onBradbury();
  const [from] = await rpc("eth_requestAccounts");
  if (!address.test(from)) throw Error("Choose a Bradbury account in your wallet.");
  const [origin, block] = await Promise.all([
    rpc("eth_getBlockByNumber", ["0x0", false]), rpc("eth_getBlockByNumber", ["latest", false]),
  ]);
  if (origin?.hash?.toLowerCase() !== genesis || !block || !/^0x[0-9a-f]+$/i.test(block.number) ||
      !/^0x[0-9a-f]+$/i.test(block.timestamp) || BigInt(block.timestamp) >= BigInt(m.deadline))
    throw Error("Cannot verify the Bradbury chain or an open appeal window.");
  const call = (to, calldata) => rpc("eth_call", [{to, data:calldata}, block.number]);
  const [mainManager, dataManager, quote, receipt] = await Promise.all([
    call(consensus, "0x3ab76e9f"), call(data, "0x3ab76e9f"), call(data, "0x326e524b" + m.tx.slice(2)),
    rpc("eth_getTransactionReceipt", [m.evmTx]),
  ]);
  const managerWord = "0x" + manager.slice(2).padStart(64, "0");
  if (mainManager?.toLowerCase() !== managerWord || dataManager?.toLowerCase() !== managerWord)
    throw Error("The wallet RPC did not return the published Phase 3 deployment.");
  if (receipt?.status !== "0x1" || receipt?.transactionHash?.toLowerCase() !== m.evmTx.toLowerCase() ||
      receipt.from?.toLowerCase() !== signers[network] || receipt.to?.toLowerCase() !== consensus ||
      !receipt.logs?.some(log => log.address?.toLowerCase() === consensus && creationEvents.includes(log.topics?.[0]?.toLowerCase()) &&
        log.topics?.[1]?.toLowerCase() === m.tx.toLowerCase()))
    throw Error("The deployment receipt does not identify this Bradbury ruling.");
  // estimateLatestAppealCharge explicitly takes this ruling ID. The decision,
  // both charge components and expiry must still match the terms displayed.
  const expected = "0x" + [m.decision, m.quote.bond, m.quote.funding, m.deadline].map(word).join("");
  if (quote?.toLowerCase() !== expected) throw Error("The chain quote changed. Review the updated case before confirming.");
  const tx = {from, to:consensus, data:appealCalldata(m.tx, m.decision),
    value:quantity(BigInt(m.quote.bond) + BigInt(m.quote.funding))};
  await rpc("eth_call", [tx, "latest"]); // Rehearse this exact call from the selected wallet.
  await onBradbury();
  const [selected] = await rpc("eth_accounts");
  if (!selected || selected.toLowerCase() !== from.toLowerCase()) throw Error("The selected account changed. Review the challenge again.");
  check();
  const envelope = await rpc("eth_sendTransaction", [{...tx, chainId:chain}]);
  if (!hash.test(envelope)) throw Error("The wallet did not return a transaction hash. Check your wallet activity.");
  return envelope;
}

// An in-flight request belongs to the decision, even if a live refresh redraws the card.
export function appendChallenge(card, m, network, stillCurrent) {
  if (m.quoteStale && m.decision && m.deadline*1000 > Date.now()) {
    const message = document.createElement("p");
    message.textContent = m.quote ? "Last observed appeal charge: " + testGen(BigInt(m.quote.bond)+BigInt(m.quote.funding)) +
      " plus gas. Waiting for a fresh Bradbury quote before enabling the wallet." :
      "Waiting for a verified Bradbury appeal quote. The recorded deadline still applies.";
    card.append(message);
  }
  if (!eligible(m)) return;
  const section = document.createElement("section");
  section.className = "appeal-action";
  const heading = document.createElement("h3");
  heading.textContent = "Challenge decision " + m.decision;
  const total = BigInt(m.quote.bond) + BigInt(m.quote.funding);
  const costs = document.createElement("p");
  costs.textContent = "Appeal bond: " + testGen(m.quote.bond) + ". Jury funding: " + testGen(m.quote.funding) +
    ". Total: " + testGen(total) + ", plus wallet gas.";
  const verification = document.createElement("p");
  verification.textContent = "Internet Court links this milestone to the ruling below. Your wallet checks the evaluator’s deployment, the ruling ID and the current decision against Bradbury before requesting confirmation.";
  const ruling = document.createElement("code");
  ruling.textContent = m.tx;
  const button = document.createElement("button");
  button.type = "button"; button.className = "button";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const key = m.tx + "/" + m.decision;
  const paint = () => {
    const state = sessions.get(key);
    const closed = Date.now() >= m.deadline * 1000 || !stillCurrent();
    button.disabled = !window.ethereum || closed || state?.busy || Boolean(state?.hash);
    button.textContent = closed ? "Challenge unavailable" : state?.hash ? "Submitted to wallet network" :
      state?.busy ? "Checking wallet…" : "Review and challenge in wallet";
    if (state?.hash) {
      const receipt = document.createElement("a");
      receipt.className = "text-link"; receipt.href = "https://scan.testnet-chain.genlayer.com/tx/" + state.hash;
      receipt.textContent = "Check the wallet transaction on Bradbury";
      status.replaceChildren(receipt);
    } else status.textContent = state?.message || (!window.ethereum ? "Use a compatible browser wallet or the CLI below." : "");
  };
  button.onclick = async () => {
    if (button.disabled || sessions.get(key)?.busy) return;
    sessions.set(key,{busy:true}); paint();
    try {
      const hash = await challenge(window.ethereum, m, network, stillCurrent);
      sessions.set(key,{hash});
    } catch (error) {
      const message = error?.code === 4001 ? "Wallet request declined." :
        "The challenge could not be confirmed. " + String(error?.shortMessage || error?.message || "Check the case and wallet activity.").slice(0,320);
      sessions.set(key,{message});
    }
    paint();
  };
  section.append(heading,costs,verification,ruling,button,status); card.append(section);
  // The case page's existing clock drives controls through expiry or a data outage.
  section.updateChallenge = paint; paint();
}
