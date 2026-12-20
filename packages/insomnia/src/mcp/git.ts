/** Sincronização com Git, pelas mesmas ações da tela. */
import { database as db } from '../common/database';
import { tr } from '../common/i18n';
import * as models from '../models';
import type { Collection } from './collection';
import { cut } from './requests';
import { maskBody, maskText, maskUrl } from './secrets';
import { fail, type Result, type ToolContext } from './tools';
import { type AppTool, ask, ensure, findProject, read } from './workspaces';

type Tool = (args: Record<string, any>, ctx: ToolContext, c: Collection) => Promise<Result>;

const actions = () => import('../ui/routes/git-actions');
const git = async () => (await import('../sync/git/git-vcs')).default;

/** Chama uma ação da tela; as de Git devolvem os erros em vez de lançar. */
async function act(action: any, params: Record<string, any>, body?: Record<string, any>, json = false): Promise<any> {
  const form = new FormData();
  if (!json) {
    Object.entries(body || {}).forEach(([k, v]) => v !== undefined && form.append(k, v));
  }
  const request = new Request('http://cometa.local/git', { method: 'POST', body: json ? JSON.stringify(body) : form });
  const result = await action({ request, params, context: undefined });
  if (result?.errors?.length) {
    fail(result.errors.map(maskText).join('; '));
  }
  return result;
}

const metaOf = (id: string) => models.workspaceMeta.getOrCreateByParentId(id);

/**
 * O app tem um repositório aberto por vez. Aqui ele passa para o desta coleção e volta para o
 * que estava, senão a tela aberta passaria a mostrar outro.
 */
async function within<T>(c: Collection, work: (params: { workspaceId: string; projectId: string }) => Promise<T>): Promise<T> {
  const vcs: any = await git();
  const { gitRepoLoader } = await actions();
  const meta = await metaOf(c.id);
  if (!meta.gitRepositoryId) {
    fail('this collection is not connected to a Git repository; use git_connect');
  }
  const open = async (id: string) => {
    const workspace = (await models.workspace.getById(id))!;
    const params = { workspaceId: id, projectId: workspace.parentId };
    await act(gitRepoLoader, params);
    return params;
  };
  const before: string | undefined = vcs._baseOpts?.repoId;
  const params = await open(c.id);
  try {
    return await work(params);
  } finally {
    // Uma ação que falhou no meio pode ter deixado as mudanças represadas.
    await db.flushChanges();
    const other = before && before !== meta.gitRepositoryId && (await db.all<any>(models.workspaceMeta.type)).find(m => m.gitRepositoryId === before);
    if (other) {
      await open(other.parentId).catch(() => { });
    }
  }
}

const files = (list: { name?: string; path: string }[]) => list.map(f => `  ${f.path}${f.name ? ` "${f.name}"` : ''}`);

async function status(): Promise<{ staged: any[]; unstaged: any[]; text: string }> {
  const vcs = await git();
  const { staged, unstaged } = await vcs.status();
  return {
    staged, unstaged,
    text: [`branch ${await vcs.getCurrentBranch()}`, ...(staged.length ? ['to be committed:', ...files(staged)] : []), ...(unstaged.length ? ['changed:', ...files(unstaged)] : []), ...(staged.length + unstaged.length ? [] : ['nothing changed since the last commit'])].join('\n'),
  };
}

/** Quem muda os dois lados escolhe de uma vez: o meu ou o de lá. */
async function merging(work: () => Promise<unknown>, conflicts?: 'mine' | 'theirs'): Promise<string> {
  try {
    await work();
    return '';
  } catch (err: any) {
    if (err?.name !== 'MergeConflictError') {
      throw err;
    }
    await db.flushChanges();
    const names = err.data.conflicts.map((k: any) => `  ${k.name} (${k.message})`).join('\n');
    if (!conflicts) {
      return fail(`both sides changed the same items:\n${names}\nNothing was merged. Ask the user which side to keep and call again with "conflicts": "mine" or "theirs"`);
    }
    const { continueMerge } = await actions();
    await continueMerge({
      handledMergeConflicts: err.data.conflicts.map((k: any) => ({ ...k, choose: conflicts === 'mine' ? k.mineBlob : k.theirsBlob })),
      commitMessage: err.data.commitMessage, commitParent: err.data.commitParent,
    });
    return `\nkept ${conflicts} in:\n${names}`;
  }
}

async function credentials(app: ToolContext['app'], args: Record<string, any>, title: string, current?: any) {
  const v = await ask(app, title, [maskUrl(args.url), `${args.author_name} <${args.author_email}>`], tr('Conectar', 'Connect'), [
    { key: 'username', label: tr('Usuário do Git', 'Git username'), optional: true },
    { key: 'token', label: current ? tr('Token de acesso (em branco, fica o atual)', 'Access token (blank keeps the current one)') : tr('Token de acesso', 'Access token'), secret: true, optional: true },
  ]);
  const keep = !v.token && current;
  return {
    uri: args.url, authorName: args.author_name, authorEmail: args.author_email,
    username: v.username || current?.username || args.username || '',
    token: keep ? current.password || current.token || '' : v.token || '',
    ...(keep && current.oauth2format ? { oauth2format: current.oauth2format } : {}),
  };
}

async function push(ctx: ToolContext, c: Collection, params: any, extra: string[] = []) {
  const vcs = await git();
  const repo = (await models.gitRepository.getById((await metaOf(c.id)).gitRepositoryId!))!;
  const branch = await vcs.getCurrentBranch();
  await ensure(ctx.app, tr(`Enviar ${c.name} para o Git?`, `Push ${c.name} to Git?`), [`${maskUrl(repo.uri)} (${branch})`, ...extra], tr('Enviar', 'Push'));
  return async () => {
    await act((await actions()).pushToGitRemoteAction, params, {});
    return `pushed to ${branch}`;
  };
}

export const gitTools: Record<string, Tool> = {
  async git_status(args, _ctx, c) {
    return within(c, async params => {
      const { canPushLoader, gitFetchAction } = await actions();
      const repo = (await models.gitRepository.getById((await metaOf(c.id)).gitRepositoryId!))!;
      const remote = [];
      if (args.remote) {
        await act(gitFetchAction, params);
        remote.push((await canPushLoader({ params } as any) as any).canPush ? 'the remote branch and this one are different' : 'the remote branch is the same');
      }
      return read([maskUrl(repo.uri), `author ${repo.author?.name} <${repo.author?.email}>`, (await status()).text, ...remote].join('\n'));
    });
  },

  async git_log(args, _ctx, c) {
    return within(c, async () => read(((await (await git()).log({ depth: args.limit ?? 30 })) || []).map((e: any) => `${e.oid.slice(0, 8)} ${new Date(e.commit.author.timestamp * 1000).toLocaleString('sv-SE')} ${e.commit.author.name}: ${e.commit.message.trim()}`).join('\n') || 'no commits yet'));
  },

  async git_diff(args, _ctx, c) {
    return within(c, async () => {
      const { head, stage, workdir } = await (await git()).fileStatus(args.path) as any;
      const [a, b] = args.staged ? [head, stage] : [stage || head, workdir];
      return read(`before:\n${cut(maskBody(a || '(does not exist)'), 12_000)}\n\nafter:\n${cut(maskBody(b || '(does not exist)'), 12_000)}`);
    });
  },

  async git_connect(args, ctx, c) {
    const meta = await metaOf(c.id);
    const repo = meta.gitRepositoryId ? await models.gitRepository.getById(meta.gitRepositoryId) : null;
    // A senha guardada vale só para o servidor dela.
    const same = repo && args.url && new URL(repo.uri).host === (URL.canParse(args.url) ? new URL(args.url).host : '');
    const full = { url: args.url ?? repo?.uri ?? fail('missing "url"'), author_name: args.author_name ?? repo?.author?.name ?? fail('missing "author_name"'), author_email: args.author_email ?? repo?.author?.email ?? fail('missing "author_email"') };
    const form = await credentials(ctx.app, full, tr(`Conectar ${c.name} ao Git`, `Connect ${c.name} to Git`), repo && (same || !args.url) ? repo.credentials : undefined);
    await act((await actions()).updateGitRepoAction, { workspaceId: c.id }, form);
    const vcs: any = await git();
    if (repo && vcs._baseOpts?.repoId === repo._id) {
      // Obriga a abrir de novo, com o endereço e a senha novos.
      vcs._baseOpts = { ...vcs._baseOpts, repoId: '' };
    }
    const text = await within(c, async () => (await status()).text);
    return { text: `connected\n${text}`, label: tr(`Conectou ${c.name} ao Git`, `Connected ${c.name} to Git`), icon: 'code-branch' };
  },

  async git_disconnect(_args, ctx, c) {
    await ensure(ctx.app, tr(`Desconectar ${c.name} do Git?`, `Disconnect ${c.name} from Git?`), [tr('A coleção fica como está. O que não foi enviado some do histórico local.', 'The collection stays as it is. Commits that were not pushed are lost.')], tr('Desconectar', 'Disconnect'));
    await act((await actions()).resetGitRepoAction, { workspaceId: c.id });
    return { text: 'disconnected', label: tr(`Desconectou ${c.name} do Git`, `Disconnected ${c.name} from Git`), icon: 'link-slash' };
  },

  async git_stage(args, _ctx, c) {
    return within(c, async params => {
      const { stageChangesAction, unstageChangesAction } = await actions();
      const { staged, unstaged } = await status();
      const from = args.unstage ? staged : unstaged;
      const paths = args.paths || from.map((f: any) => f.path);
      const missing = paths.find((p: string) => !from.some((f: any) => f.path === p));
      if (missing) {
        fail(`"${missing}" is not among the ${args.unstage ? 'staged' : 'changed'} files`);
      }
      await act(args.unstage ? unstageChangesAction : stageChangesAction, params, { paths }, true);
      return { text: (await status()).text, label: tr(`Escolheu o que vai no commit de ${c.name}`, `Chose what goes in the commit of ${c.name}`), icon: 'code-branch' };
    });
  },

  async git_commit(args, ctx, c) {
    return within(c, async params => {
      const { commitToGitRepoAction, stageChangesAction } = await actions();
      if (args.all) {
        await act(stageChangesAction, params, { paths: (await status()).unstaged.map((f: any) => f.path) }, true);
      }
      const { staged } = await status();
      if (!staged.length) {
        fail('there is nothing to commit; use git_stage first, or "all"');
      }
      const send = args.push && await push(ctx, c, params, [args.message, ...files(staged)]);
      await act(commitToGitRepoAction, params, { message: args.message });
      const sent = send ? `, ${await send()}` : '';
      return { text: `committed ${staged.length} file(s)${sent}`, label: tr(`Commit em ${c.name}: ${args.message}`, `Commit in ${c.name}: ${args.message}`), icon: 'code-commit' };
    });
  },

  async git_push(_args, ctx, c) {
    return within(c, async params => ({ text: await (await push(ctx, c, params))(), label: tr(`Enviou ${c.name} para o Git`, `Pushed ${c.name} to Git`), icon: 'cloud-arrow-up' }));
  },

  async git_pull(args, _ctx, c) {
    return within(c, async () => {
      const { pullFromGitRemote } = await actions();
      const kept = await merging(() => pullFromGitRemote(c.id), args.conflicts);
      return { text: `pulled${kept}`, label: tr(`Trouxe ${c.name} do Git`, `Pulled ${c.name} from Git`), icon: 'cloud-arrow-down' };
    });
  },

  async git_branch(args, ctx, c) {
    return within(c, async params => {
      const { checkoutGitBranchAction, createNewGitBranchAction, deleteGitBranchAction, mergeGitBranch } = await actions();
      const vcs = await git();
      const current = await vcs.getCurrentBranch();
      if (args.action === 'list') {
        const remote = await vcs.fetchRemoteBranches().catch((e: any) => [`(couldn't be read: ${maskText(e.message)})`]);
        return read(`local: ${(await vcs.listBranches()).map((b: string) => (b === current ? `${b} (current)` : b)).join(', ')}\nremote: ${remote.join(', ') || 'none'}`);
      }
      const branch: string = args.branch || fail('missing "branch"');
      const local = await vcs.listBranches();
      let text = '';
      if (args.action === 'create') {
        if (local.includes(branch)) {
          fail(`the branch "${branch}" already exists`);
        }
        await act(createNewGitBranchAction, params, { branch });
      } else if (args.action === 'checkout') {
        const { staged, unstaged } = await status();
        if (staged.length + unstaged.length) {
          fail('there are uncommitted changes; commit or discard them first');
        }
        if (!local.includes(branch) && !(await vcs.fetchRemoteBranches()).includes(branch)) {
          fail(`there is no branch "${branch}"`);
        }
        await act(checkoutGitBranchAction, params, { branch });
      } else if (args.action === 'merge') {
        text = await merging(() => mergeGitBranch({ theirsBranch: branch, workspaceId: c.id }), args.conflicts);
      } else {
        if (branch === current) {
          fail('the current branch cannot be deleted');
        }
        await ensure(ctx.app, tr(`Excluir a branch ${branch} de ${c.name}?`, `Delete the branch ${branch} of ${c.name}?`), [tr('Só a cópia deste computador. Commits que não foram enviados se perdem.', 'Only the copy in this computer. Commits that were not pushed are lost.')], tr('Excluir', 'Delete'));
        await act(deleteGitBranchAction, params, { branch });
      }
      const words: Record<string, string> = { create: tr('Criou a branch', 'Created the branch'), checkout: tr('Foi para a branch', 'Switched to the branch'), merge: tr('Juntou a branch', 'Merged the branch'), delete: tr('Excluiu a branch', 'Deleted the branch') };
      return { text: `done${text}`, label: `${words[args.action]} ${branch}`, icon: 'code-branch' };
    });
  },

  async git_discard(args, ctx, c) {
    return within(c, async params => {
      const { unstaged } = await status();
      const chosen = args.paths.map((p: string) => unstaged.find((f: any) => f.path === p) || fail(`"${p}" is not among the changed files`));
      await ensure(ctx.app, tr(`Descartar estas mudanças de ${c.name}?`, `Discard these changes of ${c.name}?`), files(chosen).map(f => f.trim()), tr('Descartar', 'Discard'));
      await act((await actions()).discardChangesAction, params, { paths: args.paths }, true);
      return { text: 'discarded', label: tr(`Descartou mudanças de ${c.name}`, `Discarded changes of ${c.name}`), icon: 'rotate-left' };
    });
  },
};

export const gitAppTools: Record<string, AppTool> = {
  async git_clone(args, { app, aliases }) {
    const project = await findProject(args.project, aliases);
    const form = await credentials(app, args, tr(`Clonar para o projeto ${project.name}`, `Clone into the project ${project.name}`));
    const result = await act((await actions()).cloneGitRepoAction, { organizationId: project.parentId, projectId: project._id }, form).finally(() => db.flushChanges());
    const id = result instanceof Response ? result.headers.get('Location')?.match(/workspace\/([^/]+)/)?.[1] : undefined;
    const workspace = id && await models.workspace.getById(id);
    return workspace
      ? { text: `cloned into ${aliases.of(workspace._id)} "${workspace.name}"`, label: tr(`Clonou ${workspace.name}`, `Cloned ${workspace.name}`), icon: 'code-branch' }
      : fail('the repository was not cloned');
  },
};
