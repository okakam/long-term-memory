import { type FormEvent, useEffect, useState } from 'react';

import type { ProjectViewResponse } from '@/lib/http/view-types';

interface DeleteProjectSectionProps {
  projectId: string;
  /** まだ読み込んでいなければ0。 */
  memberCount: number;
  onDeleted: () => void;
}

/** ownerだけに出す、projectの完全な削除。対象が変わったら`key`で作り直し、入力を持ち越さない。 */
export function DeleteProjectSection({ projectId, memberCount, onDeleted }: DeleteProjectSectionProps) {
  const [open, setOpen] = useState(false);
  const [memories, setMemories] = useState<string>('有効な記憶を数えています…');
  const [confirm, setConfirm] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void fetch(`/api/views/projects/${encodeURIComponent(projectId)}`)
      .then((response) => {
        if (!response.ok) throw new Error('request failed');
        return response.json() as Promise<ProjectViewResponse>;
      })
      .then(({ counts }) => `有効な記憶 ${Object.values(counts).reduce((sum, count) => sum + count, 0)}件`)
      .catch(() => '記憶の件数を取得できませんでした')
      .then((text) => { if (active) setMemories(text); });
    return () => { active = false; };
  }, [open, projectId]);

  function close() {
    setOpen(false);
    setConfirm('');
    setError(null);
  }

  async function deleteProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (confirm !== projectId || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
        method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm }),
      });
      if (!response.ok) throw new Error('request failed');
      onDeleted();
    } catch {
      setError('削除に失敗しました。もう一度試してください。');
      setDeleting(false);
    }
  }

  return <section className="project-delete" aria-labelledby="project-delete-heading">
    <h3 id="project-delete-heading">プロジェクトの削除</h3>
    {!open ? <div><button type="button" className="danger" onClick={() => setOpen(true)}>プロジェクトを削除</button></div> : <form onSubmit={deleteProject}>
      <p><strong>{projectId}</strong> を完全に削除します。元に戻せません。</p>
      <ul>
        <li>{memories}</li>
        <li>{memberCount > 0 ? `メンバー ${memberCount}人` : 'メンバーを読み込んでいます…'}</li>
      </ul>
      <p className="muted">アーカイブ済みの記憶、棚卸しの設定と履歴、利用履歴も消えます。ほかのメンバーも使えなくなります。共有領域へ昇格した記憶は残ります。</p>
      <label htmlFor="project-delete-confirm">確認のため、プロジェクト名を入力してください</label>
      <input id="project-delete-confirm" value={confirm} onChange={(event) => setConfirm(event.target.value)} placeholder={projectId} autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={deleting} />
      <div className="project-delete-actions">
        <button type="submit" className="danger" disabled={confirm !== projectId || deleting}>{deleting ? '削除中…' : '完全に削除'}</button>
        <button type="button" onClick={close} disabled={deleting}>やめる</button>
      </div>
      {error ? <p className="error-message" role="alert">{error}</p> : null}
    </form>}
  </section>;
}
