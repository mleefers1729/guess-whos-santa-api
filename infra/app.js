import { App } from 'aws-cdk-lib';
import { SantaStack } from './stack.js';

const app = new App();
const site = app.node.tryGetContext('site') ?? 'santa';
if (!['santa', 'mask'].includes(site)) throw new Error('site must be santa or mask');
new SantaStack(app, site === 'mask' ? 'WhosBehindTheMask' : 'GuessWhosSanta', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-east-1' },
  siteBrand: site,
});
