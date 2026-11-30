import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const sourceRoot = new URL('../src/', import.meta.url).href;

// The Node runner uses the same extensionless TypeScript imports as the Worker.
registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith(sourceRoot) || !url.endsWith('.ts')) return nextLoad(url, context);
    const source = readFileSync(fileURLToPath(url), 'utf8');
    return { format: 'module', shortCircuit: true, source: ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
    }).outputText };
  },
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      const url = new URL(specifier + '.ts', context.parentURL);
      if (existsSync(fileURLToPath(url))) return nextResolve(url.href, context);
    }
    return nextResolve(specifier, context);
  },
});

const { runExternalE2E } = await import('../src/external-e2e-runner.ts');
try {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === '--preflight-two-company') {
    // This mode takes explicit operator-owned files. It never loads staging credentials or a database by default.
    let result;
    try {
      if (args.length !== 3 || !args[2].endsWith('.mjs')) throw new Error();
      const [approvalPath, authorityPath, adapterPath] = args;
      const approval = readFileSync(approvalPath, 'utf8');
      const authority = JSON.parse(readFileSync(authorityPath, 'utf8'));
      const { preflightStagingPair } = await import('../src/staging-preflight.ts');
      const { dependencies, download } = await import(pathToFileURL(adapterPath).href);
      result = await preflightStagingPair(approval, authority, dependencies, download);
    } catch {
      result = { status: 'BLOCKED', writes: 'WRITES_DISABLED',
        issues: [{ guard: 'CONFIGURATION', code: 'OPERATOR_APPROVAL_OR_READ_ADAPTER_UNAVAILABLE' }],
        companies: [] };
    }
    console.log(JSON.stringify(result));
    if (result.status === 'BLOCKED') process.exitCode = 1;
  } else if (mode === '--automatic-staging-pilot') {
    if (args.length !== 1) throw new Error('Private automatic pilot module required');
    const { runAutomaticPilotModule } = await import('../src/automatic-pilot-admission.ts');
    console.log(JSON.stringify(await runAutomaticPilotModule(args[0])));
  } else if (mode === '--standing-staging-v1') {
    const { reportSupervisedResult, runStandingStage } = await import('./supervised-operator.mjs');
    process.exitCode = reportSupervisedResult(await runStandingStage(args));
  } else if (mode === '--supervised-v0.4.0' || mode === '--supervised-v0.5.0') {
    const { reportSupervisedResult, runSupervisedStage } = await import('./supervised-operator.mjs');
    process.exitCode = reportSupervisedResult(await runSupervisedStage(args, mode.slice(2)));
  } else if (mode === '--operator') {
    // Each stage is a separate invocation with exactly one credential-free config. Stages never chain.
    const { runOperatorStage } = await import('../src/operator-execution.ts');
    const [stage, configPath] = args.length === 2 ? args : [];
    const result = await runOperatorStage(stage, configPath);
    console.log(JSON.stringify(result));
    if (result.status !== 'PASS') process.exitCode = 1;
  } else if (mode === '--reconcile-existing') {
    const { runExistingRecovery } = await import('../src/external-e2e-recovery.ts');
    await runExistingRecovery(args);
  } else if (mode === '--verify-notification-recovery' || mode === '--recover-verified-notification') {
    const { runNotificationRecovery } = await import('../src/notification-recovery.ts');
    await runNotificationRecovery(args, mode === '--recover-verified-notification');
  } else await runExternalE2E(process.argv.slice(2));
} catch (error) {
  // Parser and transport errors can contain credentials or signed URLs.
  if (!(error instanceof SyntaxError || error instanceof TypeError) && error instanceof Error)
    console.error(error.message.replace(/https?:\/\/\S+/g, '[URL removed]'));
  else console.error('Invalid run configuration or unconfirmed transport response');
  process.exitCode = 1;
}
