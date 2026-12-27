import { useState } from 'react';
import type { Event } from 'nostr-tools/pure';
import type { PrivateReason } from '@core/reports.ts';
import { useApp } from '../context.ts';
import { hideAccount, privateReports, report } from '../lib/safety.ts';
import { Name, Sheet } from './ui.tsx';

/** With private reports on (lib/safety.ts), child abuse and intimate images are their own reasons, sent only privately. */
const REASONS: [PrivateReason, string][] = privateReports ? [
  ['spam', 'Spam or scam'],
  ['csam', 'Child sexual abuse'],
  ['ncii', 'Intimate images shared without consent'],
  ['illegal', 'Other illegal content'],
  ['impersonation', 'Pretending to be someone else'],
  ['nudity', 'Sexual content'],
  ['profanity', 'Hate or harassment'],
  ['other', 'Something else'],
] : [
  ['spam', 'Spam or scam'],
  ['illegal', 'Child safety or other illegal content'],
  ['impersonation', 'Pretending to be someone else'],
  ['nudity', 'Sexual content'],
  ['profanity', 'Hate or harassment'],
  ['other', 'Something else'],
];

/** Options for one post: show less, hide the account, or report it. */
export function PostMenu({ post, onLess, onClose, onHidden }: { post: Event; onLess?: () => void; onClose: () => void; onHidden: () => void }) {
  const { account, toast } = useApp();
  const [reporting, setReporting] = useState(false);
  return (
    <Sheet title={reporting ? 'Report this post' : 'Post options'} onClose={onClose}>
      {reporting ? (
        <ReportReasons onPick={async (reason) => {
          await report(account, post, reason);
          toast('Reported. You won’t see this account again.');
          onHidden();
          onClose();
        }} />
      ) : (
        <div className="list card">
          {onLess && <button type="button" onClick={() => (onLess(), onClose())}>Show less like this</button>}
          <button type="button" onClick={() => {
            hideAccount(post.pubkey);
            toast('Hidden. Change this in You → Your feed and AI.');
            onHidden();
            onClose();
          }}>Hide posts from <Name pubkey={post.pubkey} /></button>
          <button type="button" onClick={() => setReporting(true)}>Report…</button>
        </div>
      )}
    </Sheet>
  );
}

/** The reasons to report for, and where reports go. A report that fails to send says why and can be tried again. */
export function ReportReasons({ onPick, note }: { onPick: (reason: PrivateReason) => Promise<void>; note?: string }) {
  const { toast } = useApp();
  return (
    <div className="list card">
      {REASONS.map(([reason, label]) => (
        <button key={reason} type="button" onClick={() => onPick(reason).catch((e: Error) => toast(e.message))}>{label}</button>
      ))}
      <p className="tiny muted" style={{ padding: '8px 4px 0', margin: 0 }}>
        {note ?? (privateReports
          ? 'Reports go privately to the moderators. Except for child abuse and intimate images, they are also public Nostr events.'
          : 'Reports are public Nostr events that other apps and relays can act on.')} For child sexual abuse material, also report to
        the <a href="https://report.cybertip.org/" target="_blank" rel="noopener noreferrer">NCMEC CyberTipline</a>.
      </p>
    </div>
  );
}
