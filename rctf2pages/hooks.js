// The frontend of rCTF expects an API to talk to, and what remains of it is
// a pile of JSON files in /api-data. Answer the API requests of the frontend
// here in the browser, from those files.
//
// Follows the idea of the fetch interceptor of `rctf export`:
// https://github.com/otter-sec/rctf

(() => {
  const nativeFetch = window.fetch;
  const files = new Map();

  const respond = (body, status = 200) => {
    return new Response(JSON.stringify(body), {
      status,
      headers: {'Content-Type': 'application/json'},
    });
  };

  const notArchived = () => respond({
    kind: 'badEndpoint',
    message: 'Not available in the archive.',
    data: null,
  }, 404);

  // The content of a JSON file of the archive, null if there is no such file.
  const load = (path) => {
    if (!files.has(path)) {
      files.set(path, nativeFetch(path).then((response) => {
        const type = response.headers.get('content-type') || '';
        return response.ok && type.includes('json') ? response.json() : null;
      }).catch((err) => {
        // Let the next request try again
        files.delete(path);
        throw err;
      }));
    }

    return files.get(path);
  };

  const paginate = (list, params) => {
    const offset = parseInt(params.get('offset') || '0', 10);
    const limit = parseInt(params.get('limit') || '100', 10);
    return list.slice(offset, offset + limit);
  };

  // The teams of the leaderboard a request asks for, in the order the API
  // would list them.
  const filterTeams = (teams, params) => {
    const division = params.get('division');
    const search = (params.get('search') || '').toLowerCase();
    const challenge = params.get('challenge');

    if (division) {
      teams = teams.filter((team) => team.division === division);
    }
    if (search) {
      teams = teams.filter((team) => team.name.toLowerCase().includes(search));
    }
    if (challenge) {
      const solveTime = (team) =>
        team.solves.find((solve) => solve.id === challenge)?.solveTime;
      const points = (team) =>
        team.dynamicScores.find((score) => score.id === challenge)?.points;

      // Best score first for dynamic scoring, else first solve first
      teams = teams
          .filter((team) => (solveTime(team) ?? points(team)) !== undefined)
          .sort((a, b) => (points(b) ?? 0) - (points(a) ?? 0) ||
              (solveTime(a) ?? Infinity) - (solveTime(b) ?? Infinity));
    }

    return teams;
  };

  const leaderboard = async (params) => {
    const dump = await load('/api-data/v2/leaderboard/dump.json');
    if (!dump) {
      return null;
    }

    const teams = filterTeams(dump.leaderboard, params);
    const page = paginate(teams, params);
    const graphs = new Map(dump.graph.map((series) => [series.id, series]));

    return {
      total: teams.length,
      leaderboard: page,
      graph: page.map((team) => graphs.get(team.id)).filter(Boolean),
    };
  };

  const routes = [
    [/^\/api\/v2\/leaderboard\/with-graph$/, async (params) => {
      const data = await leaderboard(params);
      return data ? respond({
        kind: 'goodLeaderboardWithGraph',
        message: 'The leaderboard with graph was retrieved.',
        data,
      }) : notArchived();
    }],

    [/^\/api\/v2\/leaderboard\/now$/, async (params) => {
      const data = await leaderboard(params);
      return data ? respond({
        kind: 'goodLeaderboardV2',
        message: 'The leaderboard was retrieved.',
        data: {total: data.total, leaderboard: data.leaderboard},
      }) : notArchived();
    }],

    [/^\/api\/v2\/leaderboard\/graph$/, async (params) => {
      const data = await leaderboard(params);
      return data ? respond({
        kind: 'goodLeaderboardGraph',
        message: 'The leaderboard graph was retrieved.',
        data: {graph: data.graph},
      }) : notArchived();
    }],

    [/^\/api\/v2\/challs\/([^/]+)\/solves$/, async (params, id) => {
      const dump = await load(`/api-data/v2/challs/${id}/solves.json`);
      return dump ? respond({
        kind: 'goodChallengeSolvesV2',
        message: 'The challenges solves have been retrieved.',
        data: {
          solves: paginate(dump.solves, params),
          total: dump.solves.length,
          mySolvePosition: null,
        },
      }) : notArchived();
    }],

    [/^\/api\/v2\/challs\/([^/]+)\/scores$/, async (params, id) => {
      // Only challenges with dynamic scoring have scores
      const dump = await load(`/api-data/v2/challs/${id}/scores.json`) ||
          {scores: [], graph: []};
      const page = paginate(dump.scores, params);
      const userIds = new Set(page.map((score) => score.userId));

      return respond({
        kind: 'goodChallengeScoresV2',
        message: 'The challenge scores have been retrieved.',
        data: {
          scores: page,
          graph: dump.graph.filter((series) => userIds.has(series.id)),
          total: dump.scores.length,
          myPosition: null,
        },
      });
    }],

    // Nobody is logged in to an archive
    [/^\/api\/v2\/users\/me$/, async () => respond({
      kind: 'badToken',
      message: 'The token provided is invalid.',
      data: null,
    }, 401)],

    // The rest was saved as is
    [/^\/api(\/.+)$/, async (params, path) => {
      const body = await load(`/api-data${path}.json`);
      return body ? respond(body) : notArchived();
    }],
  ];

  window.fetch = function(input, init) {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request ? request.url : String(input), location.href);

    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) {
      return nativeFetch.call(this, input, init);
    }

    const method = init?.method || request?.method || 'GET';
    if (method.toUpperCase() !== 'GET') {
      return Promise.resolve(respond({
        kind: 'badEndpoint',
        message: 'This is a read-only archive.',
        data: null,
      }, 405));
    }

    for (const [regex, handler] of routes) {
      const match = url.pathname.match(regex);
      if (match) {
        return handler(url.searchParams, ...match.slice(1));
      }
    }
    return Promise.resolve(notArchived());
  };
})();

// An archived rCTF does not take flags anymore, it only says "The CTF is
// archived." where the flag would go. Put a box there that checks the flag
// against the hashes of the right ones, here in the browser.

(() => {
  // Challenge ID => SHA-256 of each of its flags
  const FLAGS = {"challenges_crypto_repeating-mistakes":["3375bc07db025196a1397c5a40e5e90efbf389da72c8e87f5705ebe72f09a033"],"challenges_crypto_repeating-mistakes-2":["aa3b900cd8fbce2d74e18031824364354c16a946f8e94623e48146956af72f1a"],"challenges_crypto_repeating-mistakes-3":["bad315e76d7cb09ba42bc2a6d7cb9409fd421263402084f349f818adb1fd2c8d"],"challenges_crypto_resistance-is-futile":["d98bd92b4886cd08ef658bc23ea19bf4254b7d0d5a7d37953d9826df9606974a"],"challenges_crypto_strange-proposal":["ffb0880a2a39727ba1ef03b8ba3a9fffc1c6a0d67588e9a8f14e8c626dbf2e59"],"challenges_crypto_sum-of-all-fears":["b8a545a455229be388e517c6cd9fe704120ade4a870cf86f247fab2284ba9325"],"challenges_forensics_goose-cross":["fa88f8c87c60f78676615ed16b57874c9b935c0883cf3167237d3271ae5cdb25"],"challenges_forensics_goose-hub":["51972a84e941731c19fedbd9d988c75752849169cb308bc81d2b1cc498f22f3d"],"challenges_forensics_goose-sanctuary":["274872708290c1cc59fbf245f82674744388ab9cf0fb8386e66737a1a8014e5d"],"challenges_forensics_the-geese-files":["e0b7e113be3e030f65915df374673a9bf5b5fd1665cac7e8a414f42776d5a73b"],"challenges_forensics_the-goose-archive":["96a607703ec71612092f1540878814de5617a0f1565a4fc0893986cf9cc6920f"],"challenges_forensics_the-goose-files":["cc38e4fa189274cd3c1287fd24df282cf2a69ed1ad1ff165aa5007e62628e18b"],"challenges_misc_a-game-of-life-and-death":["279053216453c71e42399b0689744aba7f1c11e779c393f852ea73562fc4484f"],"challenges_misc_fashionably-encoded":["dca8f45cfab35c1b90df0105b8d17c85976e14426434c08ae2f88def6a412d86"],"challenges_misc_the-pianists-hidden-message":["e42c20f2f119ad753d9f0de00da161597fa180adf98f32ef0af9e01d26d2b0ef"],"challenges_misc_youtube-music":["087adcf80007bdd543e6ab7608f331d7affe43f4d5823b6241f122e1836b65e0"],"challenges_osint_cabin-guesser":["9c9be99b7890ac2581e2b2d24ba2b3e36d88cebbc5fdf276e13d68f886d89657"],"challenges_osint_the-meaning-of-color":["9585e44c9fdeb7ac8cb768696879df4d8a08f1c680ce144fb2277f59059de8fc"],"challenges_pwn_bashful-chad":["e7f9a546014d834f798430edd5e85f4ca8dd7c32f66cc48fb7289998f8c5b1f4"],"challenges_pwn_gourdian-of-the-gate":["e9260ece5ebe3b4c7a4574419d094d7565ab20cf13eee509f537812d29bbf9f3"],"challenges_pwn_printshank-redemption":["1ec476803b8f305cf22f143c898d0373d9d9b3add1548ae2abd9f780f94d8cc2"],"challenges_pwn_pwntools-setup":["9756b7a9397eabdb77aa447101a058b3f50ae2262c55a8be818f95d0bda51dcb"],"challenges_pwn_return-of-the-pumpkin-king":["602fbba767a0db49b3665b49ef93f0b56fe6cdcb33129bef3fb0de045a6b5e24"],"challenges_pwn_stack-o-lantern":["6f1a8677a9e4387ffc9c756ce60be533ff49f424627074b83c7870ad0d861347"],"challenges_pwn_trick-or-leak":["4d520b6835ea17ec2e98f1fb69df26f2b4751519756063d369edc7040c73d74e"],"challenges_rev_bit_shuffle":["4671ac528c6a1b3d2d9bc5d6df5151a698b18c87e2921b79769986c97e938524"],"challenges_rev_bytecode-bonfire":["7175ce0dd11725f5b7518f3e0f73135aed99c7137a3735d7a4ce97a04d431d35"],"challenges_rev_maze":["a6323abd1da89eb203d813bd897461639a92cd7c229f2aa70a942558c9fa31ec"],"challenges_rev_pumpkin-patch":["001f40559c938357de5319491ab00be19f34b1314bc0ca984a46aab3935e69df"],"challenges_rev_string-me-along":["d42ddd00f824b9c1afc12c09793248778d7831d1005e566107a48002b17849d2"],"challenges_rev_xorchard":["57188ca19874543f4b43249888dd7056aae14feedaed2054b348f0bf00efad24"],"challenges_web_acme-feedback_0":["488fd92d60832a4460202cacff1770b0163478e757f31f9175bd77dcaa6168dc"],"challenges_web_acme-feedback_1":["9027776e0b96002c28ab45d73ea44fbae8c01fa35baac6d6cce4f1e354085394"],"challenges_web_acme-feedback_2":["3074f935c1b9dfb35d0505a3ac217d58da731c141f189fbd0100c967eee42286"],"challenges_web_corn-maze_0":["65fe75472cba5bd1e9cda314c742f8aca66585e2a6787250b0b885a03cc39092"],"challenges_web_corn-maze_1":["923de2182f7d166a0e19af38114a65f1f51307febda53b411c6218d41f5def55"],"challenges_web_corn-maze_2":["b7d9b7707af93049ff83a445d375d30d3498708e2a2d289698ef16dbf8e1a3a1"],"challenges_web_corn-maze_3":["42f9ed32c5f7249822bf17c0c001bddf5ad0a4f768944bbf0f80c3a25ce5f0ef"],"challenges_web_corn-maze_4":["2c2c5b2b5a5c7362bdf1d083b4de316927e5a0e07af4f49c19e5ef9775eb984e"],"challenges_web_corn-maze_5":["58d89a96ecaf40039fe2013e604220132f94a98531f13343320e15945c07d26d"],"challenges_web_corn-maze_6":["c1d370064d313af9d195469b055ac9e0407b71c32644de30ec2087f0835667a2"],"challenges_web_corn-maze_7":["f2eeb4429a86ecac518de8d13aa2058acaa3a97cb6eac3ae4ccbb6c7df12504d"],"challenges_web_corn-maze_8":["fb6d2aeef8d0db145a10b68a8f55795ef9233adee4d5dd0a2d32b052d9f28bcc"],"challenges_web_corn-maze_9":["79157a843d347715ef59a7a5d5cc1240adb593f70bf1b0b6f49219370983e6be"],"challenges_web_turn-the-tables":["7824c5cf0fb39e87b124f4bb1b7a6c8df05a31052dc7ef34801244cd8032bc11"],"challenges_web_waddle-1":["f7642a0720848383f3f56b0b3d305e0196d37aa7cb3e195b79fed6bbf77a76b9"],"challenges_web_waddle-2":["565ba64f9b75d4ffe0d37bad8c5b738680ff6b7edb491ccb2e2f14128a9d5219"],"challenges_web_waddle-3":["005673c6c2280c210ad7328b06683f940225b2b282ea8c5d321d3906b6758491"],"challenges_web_waddle-4":["ebb8d198bd6879c8f7f675c465052ba3159369118baf7da8d0ef391b4080e1c8"],"challenges_welcome_ask-for-help-1":["972c209d05d158f540aaf9090046ee3de70747b36f7586d57ed76c8d6553a968"],"challenges_welcome_ask-for-help-2":["90363f70aad1ce3c069038f7cf46d85493edc3da19eb803257694e0fc49ad621"],"challenges_welcome_john-deere":["6fbc7ef213dba8b3ac10e951dc8f93d1500a6303dcc36912c3bf57b83d88a43b"],"challenges_welcome_pwny-notes":["e84463830966dfc43f31f1634ea3fb7e6bc10fce8efce08b53774c267b37e323"],"challenges_welcome_resume-upload":["1546560550e0c656a68f695ee22e381b70dace98c4e350339e4f78d947130e07"],"challenges_welcome_welcome-to-fallctf":["820f61571f5b8570d0d529cddd545670cb05cc401dc94dbd97a36f4ba9ce713e"]};

  const FORM_HTML = `
    <submit-row>
      <input data-flag-input type="text" aria-label="Flag"
          autocomplete="off" autocorrect="off" spellcheck="false"
          style="padding-inline: 0.75rem; color: var(--foreground-l0);
              background: var(--background-l4); border: 2px solid transparent">
      <submit-notice data-tone="success" style="display: none">
        <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em"
            viewBox="0 0 24 24">
          <path fill="none" stroke="currentColor" stroke-linecap="round"
              stroke-linejoin="round" stroke-width="2" d="m5 12l5 5L20 7" />
        </svg>
        <span>Flag correct!</span>
      </submit-notice>
      <span role="status" style="display: none; align-self: center;
          color: var(--foreground-destructive)">Flag incorrect</span>
      <button type="submit" aria-label="Check flag">
        <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em"
            viewBox="0 0 256 256" fill="currentColor">
          <path d="M231.4,44.34s0,.1,0,.15l-58.2,191.94
              a15.88,15.88,0,0,1-14,11.51q-.69.06-1.38.06
              a15.86,15.86,0,0,1-14.42-9.15L107,164.15
              a4,4,0,0,1,.77-4.58l57.92-57.92a8,8,0,0,0-11.31-11.31
              L96.43,148.26a4,4,0,0,1-4.58.77L17.08,112.64
              a16,16,0,0,1,2.49-29.8l191.94-58.2.15,0
              A16,16,0,0,1,231.4,44.34Z" />
        </svg>
      </button>
    </submit-row>`;

  const sha256sum = async (string) => {
    const utf8 = new TextEncoder().encode(string);
    const hashBuffer = await crypto.subtle.digest('SHA-256', utf8);
    return Array.from(new Uint8Array(hashBuffer))
        .map((bytes) => bytes.toString(16).padStart(2, '0'))
        .join('');
  };

  const placeholder = fetch('/api/v2/integrations/client/config')
      .then((response) => response.json())
      .then((config) => config.data.flagFormatPlaceholder || 'flag{...}');

  const makeForm = (submit, chalId) => {
    const form = document.createElement('form');
    form.dataset.rctf2pages = chalId;
    form.innerHTML = FORM_HTML;

    // The style of the real form is still around, and scoped to this class
    for (const node of [form, ...form.querySelectorAll('*')]) {
      node.setAttribute('class', submit.className);
    }

    const input = form.querySelector('input');
    const correct = form.querySelector('submit-notice');
    const incorrect = form.querySelector('[role="status"]');

    placeholder.then((text) => {
      input.placeholder = text;
    });

    const setIncorrect = (isIncorrect) => {
      incorrect.style.display = isIncorrect ? '' : 'none';
      input.style.borderColor =
          isIncorrect ? 'var(--foreground-destructive)' : 'transparent';
    };
    input.addEventListener('input', () => setIncorrect(false));

    form.addEventListener('submit', async (event) => {
      event.preventDefault();

      const flag = input.value.trim();
      if (!flag) {
        return;
      }

      if (FLAGS[chalId].includes(await sha256sum(flag))) {
        input.style.display = 'none';
        correct.style.display = '';
        form.querySelector('button').disabled = true;
      } else {
        setIncorrect(true);
      }
    });

    return form;
  };

  const update = () => {
    const chalId = new URLSearchParams(location.search).get('challenge');

    for (const submit of document.querySelectorAll('challenge-submit')) {
      let form = submit.querySelector('form[data-rctf2pages]');
      if (form && form.dataset.rctf2pages !== chalId) {
        // Another challenge got opened in the same place
        form.remove();
        form = null;
      }

      const hasFlags = FLAGS[chalId]?.length > 0;
      for (const notice of submit.querySelectorAll(':scope > submit-notice')) {
        notice.style.display = hasFlags ? 'none' : '';
      }
      if (hasFlags && !form) {
        submit.append(makeForm(submit, chalId));
      }
    }
  };

  // The app renders the challenge whenever it sees fit, keep up with it.
  let pending = false;
  new MutationObserver(() => {
    if (!pending) {
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        update();
      });
    }
  }).observe(document.documentElement, {childList: true, subtree: true});
})();
