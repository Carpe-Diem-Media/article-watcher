"""Exercise the actual launcher and trusted wrapper with a Linux PTY and fake binding."""
from datetime import datetime, timezone
import errno
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ssl
import sqlite3
import threading
import hashlib
import json
import os
from pathlib import Path
import pty
import pwd
import re
import select
import shutil
import subprocess
import sys
import tempfile
import time

BUNDLE = Path(__file__).resolve().parent
ROOT, NODE = map(lambda x: str(Path(x).resolve()), sys.argv[1:])
HEAD = '7402e775c952086493a4b38b08888c3d6c461e57'
TREE = '9f7cb3773889b3fa92d033209690cfd079111907'
REF = 'https://app.plane.so/symphony-development/browse/VAW-39#comment-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
NAME = 'run-supervised-recovery.mjs'
FILES = [NAME, 'recovery-caller.mjs', 'recovery-grant.mjs', 'continuation.mjs', 'recovery-process.mjs', 'recovery-evidence.mjs', 'fingerprint-recovery-toolchain.mjs', 'recovery-toolchain-manifest.json']



NODE_DIGEST = hashlib.sha256(Path(NODE).read_bytes()).hexdigest()

def compact(value):
    return json.dumps(value, separators=(',', ':')).encode()


def sha(value):
    return hashlib.sha256(value).hexdigest()


def save(path, value):
    path.write_bytes(value if isinstance(value, bytes) else value.encode())
    path.chmod(0o600)


def fixture(directory, tls_url, cert_path):
    fake = directory / 'supervised-binding.mjs'
    marker = directory / 'connection'
    imported = directory / 'binding-import'
    save(fake, f"""import {{writeFileSync, existsSync}} from 'node:fs';
writeFileSync({json.dumps(str(imported))}, 'synthetic import');
export async function openSupervisedBinding({{assertCurrent, credentials}}) {{
  await assertCurrent();
  if(!existsSync({json.dumps(str(directory / ('confirmation-' + '2' * 64 + '.json')))})) throw Error('FIXTURE_MISSING_RECEIPT');
  if(process.env.ARTICLE_WATCHER_TEAMS_READ_TOKEN || credentials.ARTICLE_WATCHER_TEAMS_READ_TOKEN !== 'synthetic-delegation' ||
    process.env.MS_CLIENT_SECRET || credentials.MS_CLIENT_SECRET !== 'synthetic-ms') throw Error('FIXTURE_CREDENTIAL_SCOPE');
  try {{
    const probe = await fetch({json.dumps(tls_url)});
    if (!probe.ok || await probe.text() !== 'trusted') throw Error('TLS');
  }} catch {{ throw Error('FIXTURE_TLS_REJECTED'); }}
  writeFileSync({json.dumps(str(marker))}, 'synthetic D1 and provider boundary');
  throw Error('FIXTURE_SYNTHETIC_BOUNDARY');
}}
""")
    site = dict(environment='staging', origin='https://localhost:10443',
                endpoint='https://localhost:10443/wp-json/mcp/novamira', databaseFingerprint='1' * 64,
                uploadsFingerprint='2' * 64)
    common = dict(tenant='t', site='s', drive='d', team='t', channel='c', mode='workflows-webhook')
    keys = ['package:onderwys-test-1:vaw-39-onderwys-test-003', 'package:vakansie-test-2:vaw-39-vakansie-test-002']
    jobs = []
    for index, (key, category) in enumerate(zip(keys, [646, 581])):
        _, company, job = key.split(':')
        raw = dict(id=f'raw-{index}', parent=f'raw-lane-{index}')
        ready = dict(id=f'ready-{index}', parent=f'ready-lane-{index}')
        archive = f'archive-{index}'
        namespace = dict(rootId='root', companyId=f'company-{index}',
                         lanes={'00-raw-unedited': raw['parent'], '01-ready-for-wp': ready['parent'], '02-drafts-created': archive})
        source = dict(id=f'original-{index}', parent=raw['id'], etag='e', sha256='6' * 64)
        destination = dict(**common, wpOrigin=site['origin'], wpEndpoint=site['endpoint'],
                           databaseFingerprint=site['databaseFingerprint'], uploadsFingerprint=site['uploadsFingerprint'],
                           archiveParent=archive, category=category)
        setup = dict(admissionMode='route-aware-v2', databaseId='fixture-d1', sourceSha=HEAD,
                     operator='Fixture Human', company=company, job=job, raw=raw, ready=ready,
                     originals=[source], destination=destination, editorialRevision='r', decision='old decision')
        intake = dict(company=company, job=job, destination=site, originals=[source], sourceRevision='r',
                      location=dict(tenant='t', site='s', drive='d', companyLane=dict(id=namespace['companyId'], parent='root'),
                                    raw=raw, ready=ready, archive=dict(id=archive, parent=namespace['companyId'])))
        jobs.append(dict(setup=setup, namespace=namespace, intake=intake))
    binding_hash = sha(fake.read_bytes())
    original = dict(mode='supervised-v0.4.0', sourceSha=HEAD, bindingDigest=binding_hash, databaseId='fixture-d1',
                    operator='Fixture Human', owner=dict(kind='direct', actor='fixture-owner', reference='old decision',
                                                         approvedAt='2026-01-01T00:00:00Z'),
                    policy=dict(commit='a' * 40, sourceDigest='3' * 64, digest='4' * 64, revision='vaw-39-test-1', site=site),
                    jobs=jobs, teams=dict(credentialReference='fixture', webhookSha256='5' * 64))
    original_path = directory / 'original.json'
    save(original_path, compact(original))
    subject = {key: '2' * 64 for key in ('claimDigest', 'lockDigest', 'writerIdentityDigest',
        'snapshotDigest', 'peerSnapshotDigest', 'manifestDigest', 'journalDigest', 'peerJournalDigest',
        'policyDigest', 'routeDigest', 'initialPassDigest', 'finalPassDigest', 'destinationsDigest', 'providerEvidenceDigest')}
    subject.update(sourceSha=HEAD, sourceTree=TREE, databaseId='fixture-d1', key=keys[0], peerKey=keys[1],
                   originalApprovalDigest=sha(original_path.read_bytes()), writerPid=1234, priorAttemptId='previous',
                   postId=116552, attachmentId=116553)
    accepted = dict(subject)
    # Only the pins are synthesized. The real bootstrap, loader and human gate are unchanged.
    launcher = (BUNDLE / NAME).read_text()
    # Fixture-only diagnostics contain no real provider data.
    launcher = launcher.replace('} catch (error) {\n  console.log(JSON.stringify({ status:', '} catch (error) {\n  console.error(error.stack);\n  console.log(JSON.stringify({ status:')
    launcher = re.sub(r"const acceptedOriginalBinding = '[0-9a-f]+';", f"const acceptedOriginalBinding = '{binding_hash}';", launcher)

    launcher, count = re.subn(r'const accepted = \{.*?\n\};', 'const accepted = ' + compact(accepted).decode() + ';', launcher, count=1, flags=re.S)
    assert count == 1
    launcher, count = re.subn(r'const bindingFiles = \{.*?\n\};', 'const bindingFiles = ' +
                              compact({'supervised-binding.mjs': binding_hash}).decode() + ';', launcher, count=1, flags=re.S)
    assert count == 1
    subject.update( effects=['promotion', 'teams', 'archive'],
                   observed=dict(postId=116552, attachmentId=116553, status='draft', categoryIds=[646],
                                 contentVerified=True, mediaVerified=True, notificationCount=0, notificationId=None,
                                 promotion='VERIFIED_ABSENT', archived=False))
    now = int(time.time() * 1000)
    grant = dict(kind='supervised-recovery-v1', writerSettled=True, operator='Fixture Human',
                 osOperator=dict(uid=os.getuid(), username=pwd.getpwuid(os.getuid()).pw_name),
                 owner=dict(actor='fixture-owner', reference=REF, approvedAt='2026-01-01T00:00:00Z'),
                 subject=subject, attemptId='separate-attempt', startsAt=now-100, expiresAt=now-100+1200000)
    ca = directory / 'ca.pem'
    save(ca, cert_path.read_bytes())
    env = directory / 'fixture.env'
    save(env, 'MS_CLIENT_SECRET=synthetic-ms\n')
    grant['startup'] = dict(envDigest=sha(env.read_bytes()), caPath=str(ca), caDigest=sha(ca.read_bytes()))
    at = datetime.fromtimestamp((now - 1000) / 1000, timezone.utc).isoformat()
    grant['owner']['approvedAt'] = at
    def pin(path, value):
        save(path, compact(value))
        return dict(path=str(path), digest=sha(path.read_bytes()))

    def physical(path):
        st = path.stat()
        return dict(path=str(path), device=str(st.st_dev), inode=str(st.st_ino))

    allocation = directory / 'allocation'
    allocation.mkdir(mode=0o700)
    locations = {}
    for key, suffix in [('databaseDirectory','d1'), ('passDirectory','pass'),
                        ('producerDirectory','producer'), ('dispatchDirectory','dispatch')]:
        folder = allocation / suffix
        folder.mkdir(mode=0o700)
        locations[key] = folder
    db = locations['databaseDirectory'] / 'd1/miniflare-D1DatabaseObject/72a1933207364f3aa7e313641673a6c2f57558a16dd8da7e5ea525540a6f5807.sqlite'
    db.parent.mkdir(parents=True, mode=0o700)
    with sqlite3.connect(db) as connection:
        connection.execute('create table external_run (id integer primary key, binding text)')
        connection.execute("insert into external_run values (1, 'synthetic isolated allocation')")
    db.chmod(0o600)
    save(locations['dispatchDirectory'] / 'lock', 'synthetic lock')
    manifest = pin(directory / 'trial-allocation.private.json',
                   dict(databaseId='fixture-d1', **{key: str(folder) for key, folder in locations.items()}))
    refs = {name: 'fixture-' + name for name in
            ['scannerExclusion', 'stagingIsolation', 'teamsBinding', 'sharePointGrant', 'authorization']}
    targets = dict(site='s', drive='d', root='root', jobId=jobs[0]['setup']['job'],
                   verification=dict(database='1'*64, uploads='2'*64, **refs),
                   teams=dict(teamId='t', channelId='c', webhookSha256='5'*64),
                   entra=dict(tenantId='t'), staging=dict(origin=site['origin'], endpoint=site['endpoint'], category=646))
    evidence = {name: pin(directory / (name + '.json'),
                          dict(reference=ref, kind=name, result='PASS', jobKey=keys[0], databaseId='fixture-d1',
                               destinationsDigest=subject['destinationsDigest'], verifiedBy=grant['operator'],
                               verifiedAt=at)) for name, ref in refs.items()}
    recipient = pin(directory / 'recipient.json',
                    dict(kind='workflow-recipient-observation-v1', verifiedBy=grant['operator'],
                         verifiedAt=at, tenant='t', team='t', channel='c', workflowReference='fixture',
                         workflowId='fixture-workflow', webhookSha256='5'*64,
                         observedAction='post-to-approved-team-channel'))
    recipient['workflowId'] = 'fixture-workflow'
    wrangler = Path(ROOT)/'node_modules/wrangler/wrangler-dist/cli.js'
    grant['admission'] = dict(
        allocation=dict(manifest=manifest, directories={k: physical(v) for k, v in locations.items()}, database=physical(db)),
        targets=dict(original=pin(allocation/'targets.json', targets), config=pin(directory/'configured.json', targets),
                     references=evidence), recipient=recipient,
        tools=dict(nodeDigest=NODE_DIGEST, wranglerDigest=sha(wrangler.read_bytes())))
    review_pin = dict(root=str(allocation), manifestDigest=manifest['digest'],
                      directories={k: dict(name=v.name, identity={key: value for key, value in physical(v).items()
                                                                 if key != 'path'}) for k,v in locations.items()},
                      database={key: value for key, value in physical(db).items() if key != 'path'})
    launcher, count = re.subn(r'const reviewedAllocation = \{.*?\n\};',
                              'const reviewedAllocation = ' + compact(review_pin).decode() + ';',
                              launcher, count=1, flags=re.S)
    assert count == 1
    launcher = re.sub(r'const configTargetsPath = .*?;', 'const configTargetsPath = ' +
                      json.dumps(str(directory/'configured.json')) + ';', launcher, count=1)
    for name in FILES:
        save(directory / name, launcher if name == NAME else (BUNDLE / name).read_bytes())
    private_digest = sha(compact(source_collection(directory)))
    subject['privateSourceDigest'] = private_digest
    grant_path = directory / 'grant.json'
    save(grant_path, compact(grant))
    args = ['/bin/sh', str(BUNDLE / 'verified-recovery-invocation.sh'), NODE,
            sha((directory / NAME).read_bytes()), str(env), str(directory / NAME), ROOT, str(original_path),
            str(fake), str(grant_path), sha(grant_path.read_bytes()), private_digest, REF]
    return args, grant, marker, imported


def terminal(args, input_line=None, on_prompt=None, node_digest=NODE_DIGEST):
    pid, fd = pty.fork()
    if pid == 0:
        os.execv(args[0], args + [node_digest])
    out = b''
    sent = False
    deadline = time.monotonic() + 20
    try:
        while time.monotonic() < deadline:
            if not select.select([fd], [], [], 0.1)[0]:
                continue
            try:
                chunk = os.read(fd, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            out += chunk
            if b'\r\n> ' in out and not sent:
                assert input_line is not None, out.decode()
                if on_prompt:
                    on_prompt()
                os.write(fd, input_line)
                sent = True
        else:
            os.kill(pid, 9)
            raise AssertionError('terminal timeout')
    finally:
        os.close(fd)
        _, status = os.waitpid(pid, 0)
    return os.waitstatus_to_exitcode(status), out.decode(errors='replace')


def source_collection(directory):
    return [[name, sha((directory / name).read_bytes())] for name in FILES] + [
        ['src/supervised-approval.ts', sha((Path(ROOT) / 'src/supervised-approval.ts').read_bytes())]]


def test(case, tls_url, cert_path, wrong_cert):
    if case in ['missing loader', 'tampered loader', 'ignored source']:
        assert subprocess.run(['git', '-C', ROOT, 'symbolic-ref', '-q', 'HEAD'], capture_output=True).returncode == 1
        assert subprocess.check_output(['git', '-C', ROOT, 'status', '--porcelain', '--untracked-files=no']) == b''
        with tempfile.TemporaryDirectory(prefix='offline-recovery-loader-') as path:
            directory = Path(path)
            args, _, marker, imported = fixture(directory, tls_url, cert_path)
            loader = Path(ROOT) / 'src/supervised-approval.ts'
            original = loader.read_bytes()
            ignored = Path(ROOT) / 'src/node_modules'
            try:
                if case == 'missing loader':
                    loader.unlink()
                elif case == 'tampered loader':
                    loader.write_bytes(original + b'\nthrow new Error("TAMPERED_LOADER_EXECUTED");')
                else:
                    ignored.mkdir()
                    (ignored / 'ignored.mjs').write_text('throw new Error("IGNORED_SOURCE_EXECUTED");')
                    assert subprocess.run(['git', '-C', ROOT, 'check-ignore', '-q', str(ignored / 'ignored.mjs')]).returncode == 0
                rc, out = terminal(args)
                assert rc != 0 and 'RECOVERY_APPLICATION_DRIFT' in out, (case, out)
                assert not marker.exists() and not imported.exists()
            finally:
                if case == 'ignored source':
                    (ignored / 'ignored.mjs').unlink()
                    ignored.rmdir()
                else:
                    loader.write_bytes(original)
        return

    if case in ['compiler fingerprint', 'Wrangler dependency fingerprint', 'unexpected toolchain file', 'toolchain ancestor mode']:
        with tempfile.TemporaryDirectory(prefix='offline-recovery-toolchain-') as path:
            directory = Path(path)
            args, _, marker, imported = fixture(directory, tls_url, cert_path)
            modules = Path(ROOT) / 'node_modules'
            paths = {
                'compiler fingerprint': modules / 'typescript/lib/typescript.js',
                'Wrangler dependency fingerprint': modules / '@cloudflare/kv-asset-handler/package.json',
                'unexpected toolchain file': modules / 'typescript/lib/foreign.js',
                'toolchain ancestor mode': modules / '@cloudflare',
            }
            target = paths[case]
            original = target.read_bytes() if target.is_file() else None
            old_mode = target.stat().st_mode if target.exists() else None
            try:
                if case == 'toolchain ancestor mode':
                    target.chmod(0o777)
                else:
                    with target.open('ab') as stream:
                        stream.write(b'\nthrow Error("UNVERIFIED_TOOLCHAIN_EXECUTED");')
                rc, output = terminal(args)
                assert rc != 0 and 'RECOVERY_TOOLCHAIN_' in output, output
                assert 'UNVERIFIED_TOOLCHAIN_EXECUTED' not in output
                assert not marker.exists() and not imported.exists()
            finally:
                if case == 'toolchain ancestor mode':
                    target.chmod(old_mode)
                elif original is None:
                    target.unlink()
                else:
                    target.write_bytes(original)
        return

    with tempfile.TemporaryDirectory(prefix='offline-recovery-launcher-') as path:
        directory = Path(path)
        args, grant, marker, imported = fixture(directory, tls_url, cert_path)
        receipt = directory / ('confirmation-' + '2' * 64 + '.json')
        code = 'RECOVERY_PRIVATE_SOURCE_DRIFT'
        if case == 'hostile PATH':
            old = os.environ['PATH']
            shims = directory / 'tools'
            shims.mkdir()
            ran = directory / 'untrusted-executable'
            for name in ['stat', 'id', 'dirname', 'realpath', 'sha256sum', 'git', 'ss', 'node', 'wrangler', 'Wrangler']:
                shim = shims / name
                shim.write_text(f'#!/bin/sh\nprintf "%s" {name} >> "{ran}"\nexit 77\n')
                shim.chmod(0o700)
            os.environ['PATH'] = str(shims) + ':' + old
            try:
                confirmation = f"CONFIRM {grant['subject']['key']} {REF} {args[-3]}\n".encode()
                rc, output = terminal(args, confirmation)
                assert rc != 0 and 'FIXTURE_SYNTHETIC_BOUNDARY' in output, output
                assert not ran.exists()
            finally:
                os.environ['PATH'] = old
            return
        if case == 'Node digest':
            rc, output = terminal(args, node_digest='0'*64)
            assert rc != 0 and 'RECOVERY_NODE_DIGEST' in output
            assert not marker.exists() and not imported.exists() and not receipt.exists()
            return
        if case == 'Wrangler digest':
            grant['admission']['tools']['wranglerDigest'] = '0'*64
            save(directory/'grant.json', compact(grant))
            args[-3] = sha((directory/'grant.json').read_bytes())
            rc, output = terminal(args)
            assert rc != 0 and 'RECOVERY_TOOLCHAIN_DRIFT' in output, output
            assert not marker.exists() and not imported.exists() and not receipt.exists()
            return
        if case == 'physical clone':
            original = directory / 'allocation'
            clone = directory / 'clone'
            shutil.copytree(original, clone)
            db = Path(grant['admission']['allocation']['database']['path'])
            lock = original / 'dispatch/lock'
            had_db, had_lock = db.read_bytes(), lock.read_bytes()
            pin = grant['admission']['allocation']
            manifest = Path(pin['manifest']['path'])
            value = json.loads(manifest.read_bytes())
            for key, identity in pin['directories'].items():
                value[key] = identity['path'] = identity['path'].replace(str(original), str(clone))
                st = Path(identity['path']).stat()
                identity.update(device=str(st.st_dev), inode=str(st.st_ino))
            pin['database']['path'] = str(db).replace(str(original), str(clone))
            save(manifest, compact(value))
            pin['manifest']['digest'] = sha(manifest.read_bytes())
            save(directory/'grant.json', compact(grant))
            args[-3] = sha((directory/'grant.json').read_bytes())
            rc, output = terminal(args)
            assert rc != 0 and 'RECOVERY_ALLOCATION_MANIFEST' in output, output
            assert db.read_bytes() == had_db and lock.read_bytes() == had_lock
            assert not marker.exists() and not imported.exists() and not receipt.exists()
            return
        if case == 'physical clone in place':
            original = directory / 'allocation'
            preserved = directory / 'preserved'
            original.rename(preserved)
            shutil.copytree(preserved, original)
            relative_db = Path(grant['admission']['allocation']['database']['path']).relative_to(original)
            rc, output = terminal(args)
            assert rc != 0 and 'RECOVERY_ALLOCATION_DIRECTORY' in output, output
            assert (original / relative_db).read_bytes() == (preserved / relative_db).read_bytes()
            assert (original / 'dispatch/lock').read_bytes() == (preserved / 'dispatch/lock').read_bytes()
            assert not marker.exists() and not imported.exists() and not receipt.exists()
            return
        if case in ['missing targets', 'changed target reference', 'changed recipient', 'stale recipient',
                    'wrong team', 'wrong channel', 'changed workflow', 'missing recipient',
    'compiler fingerprint', 'Wrangler dependency fingerprint', 'unexpected toolchain file', 'toolchain ancestor mode']:
            code = 'RECOVERY_RECIPIENT_EVIDENCE'
            recipient = directory / 'recipient.json'
            if case == 'missing targets':
                (directory / 'allocation/targets.json').unlink()
                code = 'RECOVERY_ORIGINAL_TARGETS_REQUIRED'
            elif case == 'changed target reference':
                evidence = directory / 'scannerExclusion.json'
                value = json.loads(evidence.read_bytes())
                value['reference'] = 'wrong'
                save(evidence, compact(value))
                grant['admission']['targets']['references']['scannerExclusion']['digest'] = sha(evidence.read_bytes())
                code = 'RECOVERY_TARGET_REFERENCES'
            elif case == 'missing recipient':
                recipient.unlink()
            else:
                value = json.loads(recipient.read_bytes())
                patch = {'stale recipient': {'verifiedAt': '2026-01-01T00:00:00Z'},
                         'wrong team': {'team':'wrong'}, 'wrong channel':{'channel':'wrong'},
                         'changed workflow':{'workflowId':'changed-workflow'},
                         'changed recipient':{'observedAction':'changed'}}[case]
                value.update(patch)
                save(recipient, compact(value))
                if case != 'changed recipient':
                    grant['admission']['recipient']['digest'] = sha(recipient.read_bytes())
            save(directory/'grant.json', compact(grant))
            args[-3] = sha((directory/'grant.json').read_bytes())
            rc, output = terminal(args)
            assert rc != 0 and code in output, output
            assert not marker.exists() and not imported.exists() and not receipt.exists()
            return
        if case in ['missing toolchain manifest', 'repinned toolchain manifest']:
            manifest = directory / 'recovery-toolchain-manifest.json'
            if case == 'missing toolchain manifest':
                manifest.unlink()
                code = 'RECOVERY_GUARD_OR_PROVIDER_HOLD'
            else:
                save(manifest, manifest.read_bytes() + b' ')
                args[-2] = sha(compact(source_collection(directory)))
                code = 'RECOVERY_TOOLCHAIN_MANIFEST_DIGEST'
            rc, output = terminal(args)
            assert rc != 0 and code in output, output
            assert not marker.exists() and not imported.exists() and not receipt.exists()
            return
        if case in FILES[1:] + ['supervised-binding.mjs']:
            module = directory / case
            override = f"import {{writeFileSync as writeMarker}} from 'node:fs';\nwriteMarker({json.dumps(str(directory / 'executed'))},'bad');\n"
            save(module, override + module.read_text())
            if case == 'supervised-binding.mjs':
                code = 'RECOVERY_BINDING_DRIFT'
        elif case == 'launcher hash':
            args[3] = '0' * 64
            code = 'RECOVERY_LAUNCHER_DIGEST'
        elif case == 'permissions':
            (directory / 'recovery-caller.mjs').chmod(0o644)
            code = 'RECOVERY_PRIVATE_FILE'
        elif case in ['symlink', 'hardlink']:
            module = directory / 'recovery-grant.mjs'
            copy = directory / 'copy'
            save(copy, module.read_bytes())
            module.unlink()
            if case == 'symlink':
                module.symlink_to(copy)
                code = 'ELOOP'
            else:
                os.link(copy, module)
                code = 'RECOVERY_PRIVATE_FILE'
        elif case in ['STOP', 'WITHDRAWN']:
            save(directory / case, '')
            code = 'RECOVERY_STOPPED'
        elif case == 'owner pin':
            args[-1] = REF.replace('aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb')
            code = 'RECOVERY_GRANT_SCHEMA'
        elif case == 'technical release':
            args[-1] = 'https://app.plane.so/symphony-development/browse/VAW-39#comment-f36df16c-af95-4eb3-b33b-9a8d73753745'
            grant['owner']['reference'] = args[-1]
            save(directory / 'grant.json', compact(grant))
            args[-3] = sha((directory / 'grant.json').read_bytes())
            code = 'RECOVERY_OWNER_REFERENCE'
        elif case == 'old approval':
            args[-1] = 'https://app.plane.so/symphony-development/browse/VAW-39#comment-84a65bf2-cebb-4db8-acc3-59b6960b6bda'
            code = 'RECOVERY_OWNER_REFERENCE'
        elif case == 'operator':
            grant['osOperator']['username'] += '-wrong'
            save(directory / 'grant.json', compact(grant))
            args[-3] = sha((directory / 'grant.json').read_bytes())
            code = 'RECOVERY_OPERATOR_IDENTITY'
        elif case == 'grant digest':
            args[-3] = '0' * 64
            code = 'RECOVERY_GRANT_DIGEST'
        elif case == 'original approval':
            save(directory / 'original.json', b'{}')
            code = 'SUPERVISED_OWNER_APPROVAL_DENIED'
        elif case in ['HEAD', 'tree']:
            launcher = directory / NAME
            save(launcher, launcher.read_text().replace(HEAD if case == 'HEAD' else TREE, '0' * 40, 1))
            args[3] = sha(launcher.read_bytes())
            args[-2] = sha(compact(source_collection(directory)))
            code = 'RECOVERY_APPLICATION_DRIFT'
        elif case == 'relative argument':
            args[6] = '.'
            code = 'RECOVERY_USAGE'
        elif case == 'argument':
            args.pop()
            code = 'RECOVERY_USAGE'
        elif case == 'missing CA':
            (directory / 'ca.pem').unlink()
            code = 'RECOVERY_GUARD_OR_PROVIDER_HOLD'
        elif case == 'substituted CA':
            save(directory / 'ca.pem', wrong_cert.read_bytes())
            code = 'RECOVERY_STARTUP_DRIFT'
        elif case == 'substituted environment':
            save(directory / 'fixture.env', 'MS_CLIENT_SECRET=replaced\n')
            code = 'RECOVERY_STARTUP_DRIFT'
        elif case == 'wrong trusted CA':
            ca = directory / 'ca.pem'
            save(ca, wrong_cert.read_bytes())
            grant['startup']['caDigest'] = sha(ca.read_bytes())
            save(directory / 'grant.json', compact(grant))
            args[-3] = sha((directory / 'grant.json').read_bytes())
        elif case == 'non-TTY':
            result = subprocess.run(args + [NODE_DIGEST], input=b'', capture_output=True, timeout=20)
            assert result.returncode == 1 and b'RECOVERY_TTY_REQUIRED' in result.stdout
            assert not marker.exists() and not imported.exists() and not receipt.exists()
            return

        check = None
        data = None
        if case in ['good', 'wrong answer', 'EOF', 'cancel', 'STOP at prompt', 'withdraw at prompt', 'wrong trusted CA']:
            code = {'good':'FIXTURE_SYNTHETIC_BOUNDARY', 'wrong trusted CA':'FIXTURE_TLS_REJECTED'}.get(case, 'RECOVERY_CONFIRMATION_DENIED')
            confirmation = f"CONFIRM {grant['subject']['key']} {REF} {args[-3]}\n".encode()
            data = {'wrong answer': b'no\n', 'EOF': b'\x04', 'cancel': b'\x03'}.get(case, confirmation)
            def check():
                assert not marker.exists() and not imported.exists() and not receipt.exists()
                if case in ['STOP at prompt', 'withdraw at prompt']:
                    save(directory / ('STOP' if case == 'STOP at prompt' else 'WITHDRAWN'), '')
            if case in ['STOP at prompt', 'withdraw at prompt']:
                code = 'RECOVERY_STOPPED'
        rc, output = terminal(args, data, check)
        assert rc != 0 and (code in output or case == 'symlink' and 'RECOVERY_GUARD_OR_PROVIDER_HOLD' in output),(case, rc, output)
        assert not (directory / 'executed').exists()
        if case == 'good':
            assert marker.exists() and imported.exists() and receipt.exists()
            details = json.loads(receipt.read_text())
            assert receipt.stat().st_mode & 0o777 == 0o600
            assert details['uid'] == os.getuid() and details['username'] == grant['osOperator']['username']
            assert details['ownerDecision'] == REF and details['stdinTTY'] and details['stdoutTTY']
            rc, output = terminal(args, data)
            assert rc != 0 and 'RECOVERY_GUARD_OR_PROVIDER_HOLD' in output
            assert json.loads(receipt.read_text()) == details
        elif case == 'wrong trusted CA':
            assert not marker.exists() and imported.exists() and receipt.exists()
        else:
            assert not marker.exists() and not imported.exists() and not receipt.exists(), case


def certificate(directory, name):
    cert = directory / (name + '.pem')
    key = directory / (name + '.key')
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=offline-recovery-fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
        '-keyout', str(key), '-out', str(cert)], check=True, capture_output=True)
    return cert, key


class TLSProbe(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'trusted')

    def log_message(self, *_):
        pass


cases = FILES[1:] + ['supervised-binding.mjs', 'launcher hash', 'permissions', 'symlink', 'hardlink', 'STOP',
    'WITHDRAWN', 'owner pin', 'old approval', 'operator', 'grant digest', 'original approval', 'HEAD', 'tree',
    'argument', 'relative argument', 'non-TTY', 'wrong answer', 'EOF', 'cancel', 'STOP at prompt', 'withdraw at prompt', 'good',
    'technical release', 'wrong trusted CA', 'missing CA', 'substituted CA', 'substituted environment',
    'missing loader', 'tampered loader', 'ignored source', 'hostile PATH', 'Node digest', 'Wrangler digest', 'physical clone', 'physical clone in place',
    'missing targets', 'changed target reference', 'changed recipient', 'stale recipient',
    'wrong team', 'wrong channel', 'changed workflow', 'missing recipient',
    'compiler fingerprint', 'Wrangler dependency fingerprint', 'unexpected toolchain file', 'toolchain ancestor mode',
    'missing toolchain manifest', 'repinned toolchain manifest']
os.environ['ARTICLE_WATCHER_TEAMS_READ_TOKEN'] = 'synthetic-delegation'
with tempfile.TemporaryDirectory(prefix='offline-recovery-tls-') as path:
    cert, key = certificate(Path(path), 'approved')
    wrong, _ = certificate(Path(path), 'wrong')
    with ThreadingHTTPServer(('127.0.0.1', 0), TLSProbe) as server:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for scenario in cases:
                test(scenario, f'https://127.0.0.1:{server.server_port}/', cert, wrong)
        finally:
            server.shutdown()
            thread.join()
print(f'PASS: {len(cases)} actual launcher cases, including TLS and the post-receipt worker boundary')
