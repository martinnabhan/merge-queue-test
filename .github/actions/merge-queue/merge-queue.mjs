import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const fields = `
  id number state isDraft isCrossRepository baseRefName headRefName headRefOid
  baseRef { target { oid } }
  autoMergeRequest { enabledAt pullRequest { number } }
  stackAutoMergeRequest: autoMergeRequest(includeStack: true) { enabledAt pullRequest { number } }
  stack { id number baseRefName }
  mergeable mergeStateStatus reviewDecision
`;

// includeStack:trueでは通常のPRのrequestが返らないため両方の取得結果をまとめる
const withAutoMergeRequest = (pr) => ({ ...pr, autoMergeRequest: pr.stackAutoMergeRequest ?? pr.autoMergeRequest });

const readRequiredChecks = async (graphql, pr) => {
  const checks = [];
  let cursor;
  // queue自身のキャンセルや実行中の状態で待機し続けないよう必須チェックだけを判定する
  do {
    const { node } = await graphql(
      `query RequiredChecks($id: ID!, $cursor: String) {
        node(id: $id) { ... on PullRequest {
          commits(last: 1) { nodes { commit { statusCheckRollup {
            contexts(first: 100, after: $cursor) {
              nodes {
                ... on CheckRun { isRequired(pullRequestId: $id) conclusion }
                ... on StatusContext { isRequired(pullRequestId: $id) state }
              }
              pageInfo { hasNextPage endCursor }
            }
          } } } }
        } }
      }`,
      { id: pr.id, cursor },
    );
    const contexts = node.commits.nodes[0].commit.statusCheckRollup?.contexts;
    checks.push(...(contexts?.nodes.filter((check) => check.isRequired) ?? []));
    cursor = contexts?.pageInfo.hasNextPage ? contexts.pageInfo.endCursor : undefined;
  } while (cursor);

  if (
    checks.some((check) =>
      ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'].includes(
        check.conclusion ?? check.state,
      ),
    )
  )
    return 'FAILURE';
  return checks.length &&
    checks.every((check) => ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(check.conclusion ?? check.state))
    ? 'SUCCESS'
    : 'PENDING';
};

const decide = (item) => {
  const selected = item.members.filter((pr) => pr.state !== 'MERGED');
  if (
    !selected.length ||
    (item.stack?.baseRefName ?? item.pr.baseRefName) !== 'develop' ||
    selected.some(
      (pr) =>
        pr.state !== 'OPEN' ||
        pr.isDraft ||
        pr.isCrossRepository ||
        !pr.autoMergeRequest ||
        pr.autoMergeRequest.pullRequest.number !== item.pr.number ||
        // 必須レビューがない場合のreviewDecisionはnullなので、未承認と変更要求だけを除外する
        ['REVIEW_REQUIRED', 'CHANGES_REQUESTED'].includes(pr.reviewDecision) ||
        pr.mergeable === 'CONFLICTING' ||
        pr.checkState === 'FAILURE',
    ) ||
    item.branches.some((pr) => pr.state === 'OPEN' && pr.mergeable === 'CONFLICTING')
  )
    return 'skip';

  if (selected.some((pr) => pr.mergeable === 'UNKNOWN')) return 'wait';
  // 古いbaseのCIを待ってもスタックの履歴は揃わないためrebaseを先に行う
  if (item.stack) return item.needsRebase ? 'rebase' : 'wait';
  if (!selected.some((pr) => pr.mergeStateStatus === 'BEHIND')) return 'wait';
  return selected.every((pr) => pr.checkState === 'SUCCESS') ? 'rebase' : 'skip';
};

const readItem = async ({ graphql, rest, owner, repo }, pr) => {
  if (!pr.stack) return { pr, members: [{ ...pr, checkState: await readRequiredChecks(graphql, pr) }], branches: [pr] };
  const stack = await rest('GET', `repos/${owner}/${repo}/stacks/${pr.stack.number}`);
  const response = await graphql(
    `query Stack($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequest { ${fields} } } }`,
    { ids: stack.pull_requests.map((member) => member.node_id) },
  );
  const nodes = response.nodes.map(withAutoMergeRequest);
  const target = nodes.findIndex((member) => member.number === pr.autoMergeRequest?.pullRequest.number);
  const item = {
    pr,
    stack: { ...pr.stack, baseRefName: stack.base.ref },
    members: await Promise.all(
      nodes.slice(0, target + 1).map(async (member) => ({
        ...member,
        checkState: member.state === 'OPEN' ? await readRequiredChecks(graphql, member) : undefined,
      })),
    ),
    branches: nodes,
  };
  if (item.stack.baseRefName === 'develop') {
    // スタックではmergeStateStatusがBLOCKEDでも親のcommitを含まない場合があるため履歴を比較する
    const comparisons = await Promise.all(
      nodes
        .filter((member) => member.state === 'OPEN')
        // baseRefOidはPR作成時の値が残るためbaseRef.target.oidで現在の親commitを比較する
        .map((member) =>
          rest('GET', `repos/${owner}/${repo}/compare/${member.baseRef.target.oid}...${member.headRefOid}?per_page=1`),
        ),
    );
    item.needsRebase = comparisons.some((comparison) => comparison.behind_by > 0);
  }
  return item;
};

const readQueue = async ({ graphql, owner, repo }) => {
  const queue = [];
  let cursor;
  // 古いDraftが多くてもauto-merge対象を取りこぼさないよう全ページを読む
  do {
    const { repository } = await graphql(
      `
      query Queue($owner: String!, $repo: String!, $cursor: String) {
        repository(owner: $owner, name: $repo) {
          pullRequests(first: 100, after: $cursor, states: OPEN) {
            nodes { ${fields} }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    `,
      { owner, repo, cursor },
    );
    // スタックの子PRにも同じrequestが返るため、選択範囲の先頭ではなくrequest元だけを登録する
    queue.push(
      ...repository.pullRequests.nodes
        .map(withAutoMergeRequest)
        .filter((pr) => pr.autoMergeRequest && pr.autoMergeRequest.pullRequest.number === pr.number),
    );
    cursor = repository.pullRequests.pageInfo.hasNextPage ? repository.pullRequests.pageInfo.endCursor : undefined;
  } while (cursor);

  queue.sort(
    (a, b) =>
      Date.parse(a.autoMergeRequest.enabledAt) - Date.parse(b.autoMergeRequest.enabledAt) || a.number - b.number,
  );
  return queue;
};

const snapshot = (item) =>
  JSON.stringify([
    item.stack?.id,
    item.stack?.baseRefName,
    item.branches.map((pr) => [
      pr.number,
      pr.headRefOid,
      pr.baseRefName,
      pr.autoMergeRequest?.enabledAt,
      pr.autoMergeRequest?.pullRequest.number,
    ]),
  ]);

const requestRebase = async (graphql, rebaseStack, item) => {
  if (item.stack) {
    // 1件ずつpushすると履歴が直線でなくなりauto-mergeが解除されるため一括更新する
    await rebaseStack(
      item.stack.number,
      item.branches.filter((pr) => pr.state === 'OPEN'),
    );
    return;
  }
  await graphql(
    `
      mutation Rebase($id: ID!, $head: GitObjectID!) {
        updatePullRequestBranch(input: { pullRequestId: $id, expectedHeadOid: $head, updateMethod: REBASE }) {
          pullRequest { headRefOid }
        }
      }
    `,
    { id: item.pr.id, head: item.pr.headRefOid },
  );
};

const runMergeQueue = async ({
  graphql,
  rest,
  rebaseStack,
  owner,
  repo,
  dryRun,
  log = console.info,
  sleep = delay,
}) => {
  const readCurrent = async (number) => {
    // UNKNOWNの計算完了ではイベントが発生しないため短時間だけ再取得する
    for (let attempt = 0; attempt < 4; attempt++) {
      const { repository } = await graphql(
        `
          query Current($owner: String!, $repo: String!, $number: Int!) {
            repository(owner: $owner, name: $repo) { pullRequest(number: $number) { ${fields} } }
          }
        `,
        { owner, repo, number },
      );
      const item = await readItem({ graphql, rest, owner, repo }, withAutoMergeRequest(repository.pullRequest));
      if (decide(item) !== 'wait' || !item.members.some((pr) => pr.state === 'OPEN' && pr.mergeable === 'UNKNOWN'))
        return item;
      if (attempt === 3)
        throw new Error(`#${number}: マージ可否の計算が完了しないため次の定期実行か手動実行で再判定してください`);
      await sleep(2000);
    }
  };

  const requests = await readQueue({ graphql, owner, repo });
  const queue = await Promise.all(
    requests.map(async (pr) => {
      const item = await readItem({ graphql, rest, owner, repo }, pr);
      return decide(item) === 'wait' && item.members.some((member) => member.mergeable === 'UNKNOWN')
        ? readCurrent(pr.number)
        : item;
    }),
  );

  // 先に更新したPRのCI中に別のPRが承認されても並列でrebaseしない
  const active = queue.find((pr) => decide(pr) === 'wait');
  if (active) {
    log(`#${active.pr.number}: CIまたはGitHubのauto-mergeを待機`);
    return;
  }

  for (const candidate of queue.filter((pr) => decide(pr) === 'rebase')) {
    const current = await readCurrent(candidate.pr.number);
    // pushやauto-mergeの再設定があったら次のイベントで処理順から判定し直す
    if (snapshot(current) !== snapshot(candidate)) {
      log(`#${candidate.pr.number}: 状態が変わったため再判定を待機`);
      return;
    }
    switch (decide(current)) {
      case 'skip':
        continue;
      case 'wait':
        return;
    }
    if (dryRun) {
      log(`#${current.pr.number}: rebase対象（dry-run）`);
      return;
    }

    try {
      await requestRebase(graphql, rebaseStack, current);
      log(`#${current.pr.number}: rebaseを依頼`);
      return;
    } catch (error) {
      // 判定後にコンフリクトしたPRだけを飛ばし、権限やAPIの障害は隠さない
      const latest = await readCurrent(candidate.pr.number);
      if (latest.branches.some((pr) => pr.mergeable === 'CONFLICTING')) {
        log(`#${current.pr.number}: コンフリクトのためスキップ`);
        continue;
      }
      throw error;
    }
  }
  log('rebase対象なし');
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [owner, repo] = process.env.GITHUB_REPOSITORY.split('/');
  await runMergeQueue({
    owner,
    repo,
    dryRun: process.env.MERGE_QUEUE_DRY_RUN === 'true',
    rebaseStack: (number, branches) => {
      execFileSync('gh', ['stack', 'checkout', String(number)], { stdio: 'inherit' });
      execFileSync('gh', ['stack', 'sync'], { stdio: 'inherit' });
      // gh stack syncはpush失敗でも正常終了するため全branchの反映を確認する
      for (const { headRefName } of branches) {
        const local = execFileSync('git', ['rev-parse', `refs/heads/${headRefName}`], { encoding: 'utf8' }).trim();
        const remote = execFileSync('git', ['ls-remote', '--exit-code', 'origin', `refs/heads/${headRefName}`], {
          encoding: 'utf8',
        }).split(/\s/)[0];
        if (local !== remote) throw new Error(`${headRefName}: rebaseしたcommitがリモートへ反映されていません`);
      }
    },
    rest: async (method, path, body) => {
      const response = await fetch(`https://api.github.com/${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${process.env.GH_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2026-03-10',
          'Content-Type': 'application/json',
        },
        body: body && JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok)
        throw Object.assign(new Error(`${method} ${path}: ${result.message}`), { status: response.status });
      return result;
    },
    graphql: (query, variables) =>
      JSON.parse(
        execFileSync('gh', ['api', 'graphql', '--input', '-'], {
          input: JSON.stringify({ query, variables }),
          encoding: 'utf8',
        }),
      ).data,
  });
}

export { runMergeQueue };
