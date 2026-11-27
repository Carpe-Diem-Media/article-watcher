      if (scenario.startsWith('recovery caller')) {
        interruptPromotion = true;
        await handoff(first, 'interrupted');
        interruptPromotion = false;
        clock += 6 * 60 * 1000;
        const key = preparedArticleKey(first.setup.company, first.setup.job);
        const peerKey = preparedArticleKey(second.setup.company, second.setup.job);
        const original = await readDispatchRecoverySnapshot(allocation.db, key);
        const peer = await readDispatchRecoverySnapshot(allocation.db, peerKey);
        expect(original.job).toMatchObject({ status: 'media_complete', wp_post_id: 101, wp_attachment_id: 201,
          notification_status: 'pending', promo_status: 'pending' });
        const lockPath = join(directory, (await readdir(directory)).find(x => x.startsWith('dispatch-') && x.endsWith('.lock'))!);
        // The prior fixture handoff ran in this test process. Substitute the
        // observed identity of an actually exited synthetic subprocess only.
        const stopped = spawnSync(process.execPath, ['-e', `
          const f=require('node:fs');
          const boot=f.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
          const stat=f.readFileSync('/proc/self/stat','utf8');
          process.stdout.write(JSON.stringify({pid:process.pid,processIdentity:boot+':'+stat.slice(stat.lastIndexOf(')')+2).split(' ')[19]}));
        `], { encoding: 'utf8', env: {} });
        expect(stopped.status).toBe(0);
        const lock = { ...JSON.parse(await readFile(lockPath, 'utf8')), ...JSON.parse(stopped.stdout) };
        const lockBytes = JSON.stringify(lock);
        await writeFile(lockPath, lockBytes, { mode: 0o600 });
        const slot = hash(JSON.stringify([approval.mode, approval.digest, approval.sourceSha, approval.databaseId]));
        const pass = createRoutedPassStore(directory);
        const initial = await pass.readStaged(slot, 'initialPass') as { bytes: string; digest: string };
        const final = await pass.readStaged(slot, 'finalPass') as { bytes: string; digest: string };
        const initialRoutes = JSON.parse(initial.bytes), finalEntries = JSON.parse(final.bytes);
        const journalHash = async (setup: ReadySetup) => {
          const scope = hash(JSON.stringify({ databaseId: setup.databaseId, company: setup.company, job: setup.job }));
          return hash(await readFile(join(directory, scope + '.journal')));
        };
        const featured = JSON.parse(original.journey!.manifest).featured;
        const observed = { postId: 101, attachmentId: 201, status: 'draft', categoryIds: [first.setup.destination.category],
          contentVerified: true, mediaVerified: true, notificationCount: 0, notificationId: null,
          promotion: 'VERIFIED_ABSENT', archived: false };
        const media = { id: 201, sourceId: featured.sourceId, sourceETag: featured.sourceETag,
          sha256: featured.sha256, parentPostId: 101, featured: true };
        const subject = {
          sourceSha: approval.sourceSha, sourceTree: 'd'.repeat(40), privateSourceDigest: 'f'.repeat(64),
          originalApprovalDigest: approval.digest, databaseId: approval.databaseId, key, peerKey,
          writerPid: lock.pid, writerIdentityDigest: hash(lock.processIdentity), lockDigest: hash(lockBytes),
          claimDigest: hash(original.claim!), priorAttemptId: JSON.parse(original.claim!).attempt.id,
          snapshotDigest: dispatchRecoverySnapshotDigest(original), peerSnapshotDigest: dispatchRecoverySnapshotDigest(peer),
          manifestDigest: original.journey!.manifest_digest,
          journalDigest: await journalHash(first.setup), peerJournalDigest: await journalHash(second.setup),
          policyDigest: record.policy.digest, routeDigest: initialRoutes[0].decisionDigest,
          initialPassDigest: initial.digest, finalPassDigest: final.digest,
          destinationsDigest: hash(JSON.stringify({ site, teams: record.teams,
            jobs: jobs.map(x => ({ destination: x.setup.destination, namespace: x.namespace })) })),
          providerEvidenceDigest: hash(JSON.stringify({ facts: observed, media, peer: { draft: null, notification: { count: 0 } },
            inventory: finalEntries.map((x: any) => x.inventory) })),
          postId: 101, attachmentId: 201, observed, effects: ['promotion', 'teams', 'archive'],
        };
        const grant = { kind: 'supervised-recovery-v1', admission: { allocation: {}, targets: {}, recipient: {}, tools: {nodeDigest:'a'.repeat(64),wranglerDigest:'b'.repeat(64)} }, startup: {envDigest:'e'.repeat(64),caDigest:'c'.repeat(64),caPath:'/offline/cert.pem'}, operator: record.operator, osOperator: { uid: 1000, username: 'fixture-operator' }, writerSettled: true,
          owner: { actor: record.owner.actor, approvedAt: new Date(clock - 1).toISOString(),
            reference: 'https://app.plane.so/symphony-development/browse/VAW-39#comment-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa' },
          attemptId: 'synthetic-continuation', startsAt: clock, expiresAt: clock + 1_200_000, subject };
        const grantBytes = JSON.stringify(grant);
        const grantPath = join(directory, 'recovery-grant.json');
        await writeFile(grantPath, grantBytes, { mode: 0o600 });
        const mod = { ...recoveryDispatch, ...recoverySession, ...recoveryGraph, ...recoveryWordPress, ...recoveryStaging,
          sameSite, RoutePackages, RoutingPolicies, PolicyStore, readSupervisedProducerRecord, createRoutedPassStore };
        const invoke = (pinnedBytes = grantBytes, changeHost = (candidate: typeof host) => candidate) =>
          runRecovery({ path: grantPath, digest: hash(pinnedBytes) }, {
          core: mod, now: () => clock, expected: { ownerActor: record.owner.actor, operator: record.operator,
            ownerReference: grant.owner.reference, subject },
          assertBaseline: async () => { await readSupervisedApproval(approval); },
          compose: (loaded: typeof grant, verify: () => Promise<void>) =>
            composeRecovery(mod, { ...changeHost(host), close: async () => {} }, record, approval, () => yaml, loaded, verify, async () => {}),
        });

        await writeFile(grantPath, grantBytes + ' ');
        await expect(invoke()).rejects.toThrow('RECOVERY_GRANT_DIGEST');
        for (const field of ['sourceSha', 'originalApprovalDigest', 'manifestDigest', 'routeDigest', 'policyDigest',
          'databaseId', 'postId', 'writerPid'] as const) {
          const originalValue = subject[field];
          const changed = JSON.stringify({ ...grant, subject: { ...subject,
            [field]: typeof originalValue === 'number' ? originalValue + 1000 :
              field === 'databaseId' ? 'other-allocation' : '0'.repeat(originalValue.length) } });
          await writeFile(grantPath, changed);
          await expect(invoke(changed)).rejects.toThrow();
          expect(await readFile(lockPath, 'utf8')).toBe(lockBytes);
          expect(await readDispatchRecoverySnapshot(allocation.db, key)).toEqual(original);
        }
        await writeFile(grantPath, grantBytes);
        for (const probe of [{ verified: false }, { present: true, verified: false }]) {
          await expect(invoke(grantBytes, candidate => ({
            ...candidate,
            dispatchWordPressTeams(job) {
              const transport = candidate.dispatchWordPressTeams(job);
              return { ...transport, async request(url, init) {
                const code = url === job.setup.destination.wpEndpoint && init.body ?
                  JSON.parse(String(init.body)).params?.arguments?.parameters?.code : null;
                if (typeof code === 'string' && code.includes('$has_fields = false;')) {
                  return Response.json({ result: { structuredContent: { data: { return_value: probe } } } });
                }
                return transport.request(url, init);
              } };
            },
          }))).rejects.toThrow();
          expect(await readFile(lockPath, 'utf8')).toBe(lockBytes);
          expect(await readDispatchRecoverySnapshot(allocation.db, key)).toEqual(original);
        }
        for (const id of [first.setup.originals[0].id, finalEntries[0].inventory.artifacts[0].id]) {
          fault = { path: '/v1.0/drives/' + first.setup.destination.drive + '/items/' + id + '/content',
            change: () => new Response('damaged') };
          try { await expect(invoke()).rejects.toThrow(); } finally { fault = undefined; }
          expect(await readFile(lockPath, 'utf8')).toBe(lockBytes);
          expect(await readDispatchRecoverySnapshot(allocation.db, key)).toEqual(original);
        }
        let posts = 0;
        const result = invoke(grantBytes, candidate => ({
          ...candidate,
          dispatchWordPressTeams(job) {
            const transport = candidate.dispatchWordPressTeams(job);
            return { ...transport, async request(url, init) {
              if (url !== fixtureWebhook || init.method !== 'POST') return transport.request(url, init);
              posts++;
              expect(new Headers(init.headers).has('Authorization')).toBe(false);
              const sending = await readDispatchRecoverySnapshot(allocation.db, key);
              expect(sending.job?.notification_status).toBe('sending');
              if (scenario === 'recovery caller lost response without card') throw new Error('Synthetic lost response');
              const response = await transport.request(url, init);
              if (scenario === 'recovery caller lost response with card') throw new Error('Synthetic lost response');
              return response;
            } };
          },
        }));
        if (scenario === 'recovery caller lost response without card') {
          await expect(result).rejects.toThrow('CONTINUATION_HELD');
          expect(posts).toBe(1);
          expect(channel).toHaveLength(0);
          const held = await readDispatchRecoverySnapshot(allocation.db, key);
          expect(held.job?.notification_status).toBe('unknown');
          expect(held.journey?.state).not.toBe('awaiting_editor');
          await expect(invoke()).rejects.toThrow();
          expect(channel).toHaveLength(0);
          return;
        }
        expect(await result).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
        expect(posts).toBe(1);
        expect((await readDispatchRecoverySnapshot(allocation.db, key)).journey?.state).toBe('awaiting_editor');
        expect(await readDispatchRecoverySnapshot(allocation.db, peerKey)).toEqual(peer);
        expect(channel).toHaveLength(1);
        expect(await readdir(directory)).not.toContain(lockPath.split('/').at(-1));
        const afterWrites = providers.get(first.setup.company)!.writes();
        expect(afterWrites).toBe(5);
        expect(await handoff(first, 'replay')).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
        expect(providers.get(first.setup.company)!.writes()).toBe(afterWrites);
        expect(channel).toHaveLength(1);
        return;
      }
