import { useAccount, useConfig, useWriteContract } from 'wagmi'
import { readContract, simulateContract } from 'wagmi/actions'
import { Button } from '@antseed/ui'
import type { Channel, ChainInfo } from '../api/types'
import { CopyButton, QueryView } from '../components/ui'
import { contractAddress } from '../lib/chain'
import { CHANNEL_CLOSE_GRACE_MS, exitCommand, formatCountdown, formatReturns, withdrawableAt } from '../lib/channels'
import { shortId } from '../lib/format'
import { useWorkspace } from '../lib/queries'
import { acceptedChannels, OperatorPreflightError, operatorGate, selfOperatorNotConnected, useOperator, useOperatorRefresh } from '../lib/operator'
import { ACCEPTED_CHANNELS_ABI, CHANNELS_CLOSE_ABI } from './operator-abi'
import { ConnectedWallet } from './ConnectWallet'
import { ConnectOperatorButton, OperatorGateAlert } from './OperatorGateAlert'
import { WalletProvider } from './provider'
import { TxFeedback } from './TxFeedback'
import { useTxRunner } from './useTx'

type Hex = `0x${string}`

/** On-chain channel status: 0 none, 1 active, 2 settled, 3 timed out (withdrawn). */
const ACTIVE = 1

export interface ChannelCloseProps {
  workspaceId: string
  channel: Channel
  chain: ChainInfo
  /** `request` starts the grace period; `withdraw` returns the unused reserve once it ends. */
  step: 'request' | 'withdraw'
  /** The shown state is out of date and nothing was confirmed: re-read the channels. */
  onStale: () => void
  /** A transaction confirmed: re-read the channels. */
  onDone: (step: 'request' | 'withdraw') => void
  /** Open the authorize flow (no authorized wallet yet, and the viewer may set one). */
  onAuthorize?: () => void
}

const GATE_ACTION = { request: 'request-close', withdraw: 'withdraw-reserve' } as const

/**
 * The gateway-held wallet is its own operator and is not connected here:
 * connect it if you hold its key, or the CLI on the gateway host signs with it.
 */
function CliFallback({ workspaceId, channel, step, operator, connected }: { workspaceId: string; channel: Channel; step: 'request' | 'withdraw'; operator: string | null; connected: string | undefined }) {
  const workspace = useWorkspace(workspaceId)
  return (
    <div className="gc-stack gc-stack--tight">
      <p className="gc-muted">This workspace's authorized wallet is the wallet the gateway holds. Connect it if you hold its key, or run this on the gateway host, with the gateway's --data-dir and --config if it does not use the defaults (the workspace wallet pays the network fee in ETH):</p>
      <QueryView query={workspace}>
        {({ buyerIdentity }) => {
          const command = exitCommand(step, channel.channelId, buyerIdentity)
          return <div className="gc-address"><code className="gc-mono">{command}</code><CopyButton value={command} label="Copy command" /></div>
        }}
      </QueryView>
      <ConnectOperatorButton operator={operator} connected={connected} />
    </div>
  )
}

function Steps({ workspaceId, channel, chain, step, onStale, onDone, onAuthorize }: ChannelCloseProps) {
  const { address } = useAccount()
  const config = useConfig()
  const operator = useOperator(workspaceId)
  const { refresh } = useOperatorRefresh(workspaceId)
  const runner = useTxRunner(chain.chainId)
  const { writeContractAsync } = useWriteContract()

  if (selfOperatorNotConnected(operator.data, address)) return <CliFallback workspaceId={workspaceId} channel={channel} step={step} operator={operator.data?.operator ?? null} connected={address} />
  const gate = operatorGate(operator.data, address, GATE_ACTION[step])
  if (!gate.ok) return <OperatorGateAlert gate={gate} state={operator.data} connected={address} onAuthorize={onAuthorize} />

  const channelId = channel.channelId as Hex
  let contract: Hex
  /** Live on-chain state right before signing, so a stale row cannot send a doomed transaction. */
  async function preflight(): Promise<void> {
    contract = await acceptedChannels(contractAddress(chain, 'deposits'), (address, functionName) => readContract(config, { address, abi: ACCEPTED_CHANNELS_ABI, functionName, chainId: chain.chainId }))
    const [, , , , , , , closeRequestedAt, status] = await readContract(config, { address: contract, abi: CHANNELS_CLOSE_ABI, functionName: 'channels', args: [channelId], chainId: chain.chainId })
    if (status === 0) throw new OperatorPreflightError('This channel is not on the contract that can return its reserve, so nothing was sent.', true)
    if (status !== ACTIVE) throw new OperatorPreflightError('This channel is already settled or closed; nothing is left to do. The list now shows it.', true)
    if (step === 'request' && closeRequestedAt > 0n) throw new OperatorPreflightError('A close was already requested for this channel. The list now shows when the reserve can be withdrawn.', true)
    if (step === 'withdraw' && Number(closeRequestedAt) * 1000 + CHANNEL_CLOSE_GRACE_MS > Date.now()) {
      throw new OperatorPreflightError(`The grace period ends in ${formatCountdown(Number(closeRequestedAt) * 1000 + CHANNEL_CLOSE_GRACE_MS)}. Withdraw then.`, true)
    }
    await simulateContract(config, { account: address as Hex, address: contract, abi: CHANNELS_CLOSE_ABI, functionName: step === 'request' ? 'requestClose' : 'withdraw', args: [channelId], chainId: chain.chainId })
  }

  async function submit() {
    const hash = await runner.run([{
      label: step === 'request' ? 'Request close' : 'Withdraw reserve',
      check: preflight,
      send: () => writeContractAsync({ address: contract, abi: CHANNELS_CLOSE_ABI, functionName: step === 'request' ? 'requestClose' : 'withdraw', args: [channelId], chainId: chain.chainId }),
    }], {
      onStale: () => {
        void refresh().catch(() => undefined)
        onStale()
      },
    })
    if (hash) onDone(step)
  }

  const at = withdrawableAt(channel)
  return (
    <div className="gc-stack">
      {step === 'request'
        ? <p className="gc-muted">The seller gets 15 minutes to settle what was spent. After that, withdraw what is left of the reserve ({formatReturns(channel)}) back to the workspace balance. Both steps are signed by the authorized wallet {shortId(gate.operator)}, which pays the network fee in ETH on {chain.name}.</p>
        : <p className="gc-muted">The grace period {at && at > Date.now() ? `ends in ${formatCountdown(at)}` : 'has ended'}. Withdrawing returns what is left of the reserve ({formatReturns(channel)}) to the workspace balance; nothing leaves the workspace.</p>}
      <TxFeedback chain={chain} runner={runner} done={step === 'request' ? 'Close requested. Withdraw the reserve in 15 minutes.' : 'Reserve returned to the balance.'} />
      <Button fullWidth disabled={runner.running} onClick={() => void submit()}>
        {runner.running ? 'Working…' : step === 'request' ? 'Request on-chain close' : 'Withdraw unused reserve'}
      </Button>
    </div>
  )
}

/** On-chain close of one channel with the authorized wallet: request, then withdraw after the grace period. */
export default function ChannelClose(props: ChannelCloseProps) {
  return (
    <WalletProvider chain={props.chain}>
      <div className="gc-stack">
        <ConnectedWallet />
        <Steps {...props} />
      </div>
    </WalletProvider>
  )
}
