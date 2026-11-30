import { registerSupervisedScenarios } from './support/routed-supervised-scenarios';

registerSupervisedScenarios([
  ['independent failure', 3],
  ['invalid READY', 2],
]);
