import { registerSupervisedScenarios } from './support/routed-supervised-scenarios';

registerSupervisedScenarios([
  ['same local job', 2],
  ['invalid content', 4],
  ['missing source', 2],
]);
