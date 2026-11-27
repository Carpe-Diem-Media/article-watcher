"""Exercise the actual launcher and trusted wrapper with a Linux PTY and fake binding."""
import errno
import hashlib
import json
import os
from pathlib import Path
import pty
import pwd
import re
import select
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
FILES = [NAME, 'recovery-caller.mjs', 'recovery-grant.mjs', 'continuation.mjs']


def compact(value):
    return json.dumps(value, separators=(',', ':')).encode()


def sha(value):
    return hashlib.sha256(value).hexdigest()


def save(path, value):
    path.write_bytes(value if isinstance(value, bytes) else value.encode())
    path.chmod(0o600)


def fixture(directory):
    fake = directory / 'supervised-binding.mjs'
    marker = directory / 'connection'
    imported = directory / 'binding-import'
    save(fake, f"""import {{writeFileSync, existsSync}} from 'node:fs';
writeFileSync({json.dumps(str(imported))}, 'synthetic import');
export async function openSupervisedBinding({{assertCurrent}}) {{
  await assertCurrent();
  if(!existsSync({json.dumps(str(directory / ('confirmation-' + '2' * 64 + '.json')))})) throw Error('FIXTURE_MISSING_RECEIPT');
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
    launcher, count = re.subn(r'const accepted = \{.*?\n\};', 'const accepted = ' + compact(accepted).decode() + ';', launcher, count=1, flags=re.S)
    assert count == 1
    launcher, count = re.subn(r'const bindingFiles = \{.*?\n\};', 'const bindingFiles = ' +
                              compact({'supervised-binding.mjs': binding_hash}).decode() + ';', launcher, count=1, flags=re.S)
    assert count == 1
    for name in FILES:
        save(directory / name, launcher if name == NAME else (BUNDLE / name).read_bytes())
    private_digest = sha(compact([[name, sha((directory / name).read_bytes())] for name in FILES]))
    subject.update(privateSourceDigest=private_digest, effects=['promotion', 'teams', 'archive'],
                   observed=dict(postId=116552, attachmentId=116553, status='draft', categoryIds=[646],
                                 contentVerified=True, mediaVerified=True, notificationCount=0, notificationId=None,
                                 promotion='VERIFIED_ABSENT', archived=False))
    now = int(time.time() * 1000)
    grant = dict(kind='supervised-recovery-v1', writerSettled=True, operator='Fixture Human',
                 osOperator=dict(uid=os.getuid(), username=pwd.getpwuid(os.getuid()).pw_name),
                 owner=dict(actor='fixture-owner', reference=REF, approvedAt='2026-01-01T00:00:00Z'),
                 subject=subject, attemptId='separate-attempt', startsAt=now-100, expiresAt=now-100+1200000)
    grant_path = directory / 'grant.json'
    save(grant_path, compact(grant))
    env = directory / 'fixture.env'
    save(env, '# intentionally empty\n')
    args = ['/bin/sh', str(BUNDLE / 'verified-recovery-invocation.sh'), NODE,
            sha((directory / NAME).read_bytes()), str(env), str(directory / NAME), ROOT, str(original_path),
            str(fake), str(grant_path), sha(grant_path.read_bytes()), private_digest, REF]
    return args, grant, marker, imported


def terminal(args, input_line=None, on_prompt=None):
    pid, fd = pty.fork()
    if pid == 0:
        os.execv(args[0], args)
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


def test(case):
    with tempfile.TemporaryDirectory(prefix='offline-recovery-launcher-') as path:
        directory = Path(path)
        args, grant, marker, imported = fixture(directory)
        receipt = directory / ('confirmation-' + '2' * 64 + '.json')
        code = 'RECOVERY_PRIVATE_SOURCE_DRIFT'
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
            args[-2] = sha(compact([[name, sha((directory / name).read_bytes())] for name in FILES]))
            code = 'RECOVERY_APPLICATION_DRIFT'
        elif case == 'relative argument':
            args[6] = '.'
            code = 'RECOVERY_USAGE'
        elif case == 'argument':
            args.pop()
            code = 'RECOVERY_USAGE'
        elif case == 'non-TTY':
            result = subprocess.run(args, input=b'', capture_output=True, timeout=20)
            assert result.returncode == 1 and b'RECOVERY_TTY_REQUIRED' in result.stdout
            assert not marker.exists() and not imported.exists() and not receipt.exists()
            return

        check = None
        data = None
        if case in ['good', 'wrong answer', 'EOF', 'cancel', 'STOP at prompt', 'withdraw at prompt']:
            code = 'FIXTURE_SYNTHETIC_BOUNDARY' if case == 'good' else 'RECOVERY_CONFIRMATION_DENIED'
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
        else:
            assert not marker.exists() and not imported.exists() and not receipt.exists(), case


cases = FILES[1:] + ['supervised-binding.mjs', 'launcher hash', 'permissions', 'symlink', 'hardlink', 'STOP',
    'WITHDRAWN', 'owner pin', 'old approval', 'operator', 'grant digest', 'original approval', 'HEAD', 'tree',
    'argument', 'relative argument', 'non-TTY', 'wrong answer', 'EOF', 'cancel', 'STOP at prompt', 'withdraw at prompt', 'good']
for scenario in cases:
    test(scenario)
print(f'PASS: {len(cases)} actual launcher cases, including synthetic connection after a write-once receipt')
