import type { CommitObj, CommitType } from './types';
import { REPO_FULL_NAME } from './types';

const AuthorMap = new Map<string, string | Promise<string | undefined>>();

export function getCommitType(message: string): CommitType {
  if (message.startsWith('perf')) return 'performance';
  if (message.startsWith('feat')) return 'features';
  if (message.startsWith('fix') || message.startsWith('hotfix'))
    return 'bugFix';
  if (message.startsWith('docs')) return 'doc';
  return 'other';
}

async function fetchAuthor(
  commitId: string,
  email: string,
): Promise<string | undefined> {
  if (AuthorMap.has(email)) {
    return AuthorMap.get(email);
  }

  const token = process.env['GITHUB_AUTH_TOKEN'];
  if (token === undefined || token === '') {
    return undefined;
  }

  const fetchPromise = (async () => {
    try {
      const res = await fetch(
        `https://api.github.com/repos/${REPO_FULL_NAME}/commits/${commitId}`,
        {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        },
      );
      if (!res.ok) {
        throw new Error(`Request failed with status code ${res.status}`);
      }
      const data: unknown = await res.json();
      if (
        typeof data !== 'object' ||
        data === null ||
        !('author' in data) ||
        typeof data.author !== 'object' ||
        data.author === null ||
        !('login' in data.author) ||
        typeof data.author.login !== 'string'
      ) {
        throw new Error('Missing GitHub author login');
      }
      return data.author.login;
    } catch (e) {
      console.warn(
        `Failed to fetch author for commit ${commitId}:`,
        e instanceof Error ? e.message : e,
      );
      return undefined;
    }
  })();

  AuthorMap.set(email, fetchPromise);

  const result = await fetchPromise;
  if (result !== undefined && result !== '') {
    AuthorMap.set(email, result);
  }
  return result;
}

export async function getReleaseInfo(
  commit: string,
  commitObj: CommitObj,
): Promise<CommitObj> {
  const commitRegex = /(.*)\(#(\d*)\)/;
  const [commitId, message, email] = commit.split('--');

  const author =
    commitId !== undefined && email !== undefined
      ? await fetchAuthor(commitId, email)
      : undefined;
  if (author !== undefined && author !== '') {
    commitObj.author = author;
  }

  const matchTarget = message || commitObj.summary;
  const match = matchTarget.match(commitRegex);

  if (match !== null && match[1] !== undefined && match[2] !== undefined) {
    commitObj.pullRequestId = match[2];
    commitObj.message = match[1].trim();
  }

  return commitObj;
}

export function getReleaseNoteLine(
  commit: CommitObj,
  lang: 'en' | 'zh' = 'en',
) {
  const { pullRequestId, summary, summary_zh, author } = commit;
  const hasAuthor = author !== undefined && author !== '';
  const pullRequest =
    pullRequestId !== undefined && pullRequestId !== ''
      ? `https://github.com/${REPO_FULL_NAME}/pull/${pullRequestId}`
      : '';

  if (lang === 'en') {
    return `- ${summary}${hasAuthor ? ` by @${author}` : ''}${
      pullRequest !== '' ? ` in ${pullRequest}` : ''
    }\n`;
  }
  return `- ${summary_zh}${hasAuthor ? ` 由 @${author} 实现` : ''}${
    pullRequest !== '' ? `， 详情可查看 ${pullRequest}` : ''
  }\n`;
}
