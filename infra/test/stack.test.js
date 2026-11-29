import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { SantaStack } from '../stack.js';

const app = new App();
const stack = new SantaStack(app, 'Test', {
  env: { account: '111111111111', region: 'us-east-1' },
});
const template = Template.fromStack(stack);

test('stack synthesis needs no AWS context lookups', () => {
  assert.equal(app.synth().manifest.missing?.length ?? 0, 0);
});

test('Mask infrastructure is opt-in and uses isolated resources and configuration', () => {
  const maskApp = new App();
  const mask = Template.fromStack(new SantaStack(maskApp, 'WhosBehindTheMask', {
    env: { account: '111111111111', region: 'us-east-1' }, siteBrand: 'mask',
  }));
  assert.equal(maskApp.synth().manifest.missing?.length ?? 0, 0);
  mask.resourceCountIs('AWS::RDS::DBInstance', 1);
  mask.resourceCountIs('AWS::S3::Bucket', 3);
  mask.resourceCountIs('AWS::CloudFront::Distribution', 1);
  mask.resourceCountIs('AWS::IAM::OIDCProvider', 0);
  mask.hasResourceProperties('AWS::RDS::DBInstance', {
    DBName: 'maskgame', PubliclyAccessible: false, StorageEncrypted: true, DeletionProtection: true,
  });
  mask.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: { Aliases: ['whosbehindthemask.com'] },
  });
  mask.hasResourceProperties('AWS::ECS::TaskDefinition', {
    ContainerDefinitions: Match.arrayWith([Match.objectLike({
      Environment: Match.arrayWith([
        { Name: 'CLIENT_ORIGIN', Value: 'https://whosbehindthemask.com' },
        { Name: 'SITE_BRAND', Value: 'mask' },
        { Name: 'ENABLED_SEASONAL_PACKS', Value: { Ref: 'EnabledSeasonalPacks' } },
        { Name: 'DATABASE_NAME', Value: 'maskgame' },
        { Name: 'AUTH_EMAIL_FROM', Value: 'signin@whosbehindthemask.com' },
      ]),
      Secrets: Match.arrayWith([{
        Name: 'SENDGRID_API_KEY',
        ValueFrom: { 'Fn::Join': ['', [{ Ref: 'MaskSendGridSecretArn' }, ':apiKey::']] },
      }]),
    })]),
  });
  const maskText = JSON.stringify(mask.toJSON());
  assert.ok(maskText.includes('MaskSendGridSecretArn'));
  assert.doesNotMatch(maskText, /guesswhossanta\.com|guesswhossanta\/sendgrid-api-key|GitHubFrontendDeploy|GitHubApiDeploy/);
  const parameters = mask.toJSON().Parameters;
  assert.equal(parameters.EnabledSeasonalPacks.Default, '');
  assert.deepEqual(parameters.EnabledSeasonalPacks.AllowedValues, ['', 'santa']);
  assert.match(parameters.MaskSendGridSecretArn.AllowedPattern, /whosbehindthemask/);
  assert.throws(() => new SantaStack(new App(), 'Invalid', { siteBrand: 'other' }), /Unsupported site brand/);
});

test('database is private, encrypted and protected from deletion', () => {
  template.hasResourceProperties('AWS::RDS::DBInstance', {
    PubliclyAccessible: false, StorageEncrypted: true, DeletionProtection: true, BackupRetentionPeriod: 7,
  });
  template.hasResource('AWS::RDS::DBInstance', {
    DeletionPolicy: 'Snapshot', UpdateReplacePolicy: 'Snapshot',
  });
  template.resourceCountIs('AWS::EC2::NatGateway', 0);
});

test('masked photos and shared result images expire after 30 days', () => {
  template.hasResourceProperties('AWS::S3::Bucket', {
    LifecycleConfiguration: {
      Rules: Match.arrayWith([
        Match.objectLike({ Prefix: 'media/', ExpirationInDays: 30, Status: 'Enabled' }),
        Match.objectLike({ Prefix: 'shares/', ExpirationInDays: 30, Status: 'Enabled' }),
      ]),
    },
    PublicAccessBlockConfiguration: {
      BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true,
    },
  });
});

test('shared images are publicly readable only through their dedicated CDN path', () => {
  const [distribution] = Object.values(template.findResources('AWS::CloudFront::Distribution'));
  const distributionConfig = distribution.Properties.DistributionConfig;
  const behaviors = distributionConfig.CacheBehaviors;
  const shares = behaviors.find((behavior) => behavior.PathPattern === '/shares/*');
  const media = behaviors.find((behavior) => behavior.PathPattern === '/media/*');
  const origins = new Map(distributionConfig.Origins.map((origin) => [origin.Id, origin]));
  assert.ok(shares);
  assert.deepEqual(origins.get(shares.TargetOriginId).DomainName, origins.get(media.TargetOriginId).DomainName);
  assert.equal(shares.TrustedKeyGroups, undefined);
  assert.equal(shares.ViewerProtocolPolicy, 'https-only');
  assert.notEqual(shares.CachePolicyId, media.CachePolicyId);
  assert.equal(shares.FunctionAssociations, undefined);
});

test('original photos have a separate private encrypted bucket with 30-day expiration', () => {
  template.hasResourceProperties('AWS::S3::Bucket', {
    LifecycleConfiguration: {
      Rules: Match.arrayWith([Match.objectLike({ Prefix: 'reveals/', ExpirationInDays: 30, Status: 'Enabled' })]),
    },
    BucketEncryption: {
      ServerSideEncryptionConfiguration: Match.arrayWith([{
        ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' },
      }]),
    },
    PublicAccessBlockConfiguration: {
      BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true,
    },
  });
  const [distribution] = Object.values(template.findResources('AWS::CloudFront::Distribution'));
  const behaviors = distribution.Properties.DistributionConfig.CacheBehaviors;
  const reveal = behaviors.find((behavior) => behavior.PathPattern === '/reveals/*');
  const media = behaviors.find((behavior) => behavior.PathPattern === '/media/*');
  assert.notEqual(reveal.TargetOriginId, media.TargetOriginId);
  assert.equal(reveal.TrustedKeyGroups.length, 1);
  assert.equal(reveal.CachePolicyId, '4135ea2d-6df8-44a3-9df3-4b5a84be39ad');
  assert.equal(reveal.ViewerProtocolPolicy, 'https-only');
  assert.equal(reveal.FunctionAssociations, undefined);
  const policyId = reveal.ResponseHeadersPolicyId.Ref;
  const policy = template.toJSON().Resources[policyId].Properties.ResponseHeadersPolicyConfig;
  assert.ok(policy.CustomHeadersConfig.Items.some((header) =>
    header.Header === 'Cache-Control' && header.Value === 'private, no-store' && header.Override));
});

test('API never caches, media requires signatures, SPA rewrite is web-only', () => {
  const resources = template.findResources('AWS::CloudFront::Distribution');
  const [distribution] = Object.values(resources);
  const config = distribution.Properties.DistributionConfig;
  assert.equal(config.CustomErrorResponses, undefined);
  assert.equal(config.DefaultCacheBehavior.FunctionAssociations.length, 1);
  const api = config.CacheBehaviors.find((behavior) => behavior.PathPattern === '/api/*');
  assert.equal(api.FunctionAssociations, undefined);
  assert.equal(api.CachePolicyId, '4135ea2d-6df8-44a3-9df3-4b5a84be39ad');
  assert.equal(api.ViewerProtocolPolicy, 'https-only');
  const media = config.CacheBehaviors.find((behavior) => behavior.PathPattern === '/media/*');
  assert.equal(media.TrustedKeyGroups.length, 1);
  assert.equal(media.FunctionAssociations, undefined);
  template.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
    OriginAccessControlConfig: Match.objectLike({ SigningBehavior: 'always', SigningProtocol: 'sigv4' }),
  });
});

test('API container disables original uploads and uses ARM64 with verified DB TLS', () => {
  template.hasResourceProperties('AWS::ECS::TaskDefinition', {
    RuntimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
    ContainerDefinitions: Match.arrayWith([Match.objectLike({
      Environment: Match.arrayWith([
        { Name: 'DATABASE_CA_FILE', Value: '/app/certs/rds.pem' },
        { Name: 'ENABLE_LOCAL_UPLOADS', Value: 'false' },
      ]),
      Secrets: Match.arrayWith([Match.objectLike({ Name: 'MEDIA_PRIVATE_KEY', ValueFrom: { Ref: Match.stringLikeRegexp('^MediaSigningKey') } })]),
    })]),
  });
  template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
    Protocol: 'HTTPS', Port: 443,
    DefaultActions: Match.arrayWith([Match.objectLike({ Type: 'fixed-response' })]),
  });
});

test('API can sign photo URLs and manage only the photo prefixes', () => {
  const [task] = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
  const env = Object.fromEntries(task.Properties.ContainerDefinitions[0].Environment.map((e) => [e.Name, e.Value]));
  assert.deepEqual(env.MEDIA_KEY_PAIR_ID, { Ref: Object.keys(template.findResources('AWS::CloudFront::PublicKey'))[0] });
  assert.ok(env.REVEAL_BUCKET.Ref);
  assert.equal(task.Properties.Memory, '1024');
  const statements = Object.values(template.findResources('AWS::IAM::Policy'))
    .flatMap((policy) => policy.Properties.PolicyDocument.Statement);
  const s3Resources = JSON.stringify(statements.filter((statement) =>
    [statement.Action].flat().some((action) => action.startsWith('s3:DeleteObject'))));
  assert.match(s3Resources, /\/media\/\*/);
  assert.match(s3Resources, /\/reveals\/\*/);
});

test('apiImageTag reuses an already-published API image instead of building one', () => {
  const pinnedApp = new App({ context: { apiImageTag: 'abc123' } });
  const pinned = Template.fromStack(new SantaStack(pinnedApp, 'Pinned', {
    env: { account: '111111111111', region: 'us-east-1' },
  }));
  const image = JSON.stringify(pinned.findResources('AWS::ECS::TaskDefinition'));
  assert.match(image, /cdk-hnb659fds-container-assets-111111111111-us-east-1:abc123"/);
});

test('sign-in email injects the existing cross-region SendGrid secret only through the execution role', () => {
  template.resourceCountIs('AWS::SES::EmailIdentity', 0);
  template.hasResourceProperties('AWS::ECS::TaskDefinition', {
    ContainerDefinitions: Match.arrayWith([Match.objectLike({
      Environment: Match.arrayWith([{ Name: 'AUTH_EMAIL_FROM', Value: 'signin@guesswhossanta.com' }]),
      Secrets: Match.arrayWith([{
        Name: 'SENDGRID_API_KEY',
        ValueFrom: { 'Fn::Join': ['', [
          'arn:', { Ref: 'AWS::Partition' },
          ':secretsmanager:us-east-2:111111111111:secret:guesswhossanta/sendgrid-api-key-9mUh3W:guesswhossanta/sendgrid-api-key::',
        ]] },
      }]),
    })]),
  });
  const [task] = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
  const policies = Object.values(template.findResources('AWS::IAM::Policy'));
  const secretReaders = policies.filter((policy) => policy.Properties.PolicyDocument.Statement.some((statement) =>
    [statement.Action].flat().includes('secretsmanager:GetSecretValue') &&
    JSON.stringify(statement.Resource).includes('sendgrid-api-key')));
  assert.equal(secretReaders.length, 1);
  assert.deepEqual(secretReaders[0].Properties.Roles, [{ Ref: task.Properties.ExecutionRoleArn['Fn::GetAtt'][0] }]);
  assert.ok(!JSON.stringify(policies).includes('ses:'));
});

test('GitHub deployment trusts only the intended repository on main and separates publishing privileges', () => {
  const resources = template.toJSON().Resources;
  const roles = Object.entries(template.findResources('AWS::IAM::Role'));
  const policiesFor = (id) => Object.values(template.findResources('AWS::IAM::Policy'))
    .filter((policy) => policy.Properties.Roles.some((role) => role.Ref === id))
    .flatMap((policy) => policy.Properties.PolicyDocument.Statement);
  const deployments = roles.filter(([, role]) => role.Properties.AssumeRolePolicyDocument.Statement
    .some((statement) => statement.Action === 'sts:AssumeRoleWithWebIdentity'));
  assert.equal(deployments.length, 2);
  const [providerId, provider] = Object.entries(resources)
    .find(([, resource]) => resource.Type === 'AWS::IAM::OIDCProvider');
  assert.equal(provider.Properties.Url, 'https://token.actions.githubusercontent.com');
  assert.deepEqual(provider.Properties.ClientIdList, ['sts.amazonaws.com']);
  const subjects = new Set();
  for (const [id, role] of deployments) {
    const trust = role.Properties.AssumeRolePolicyDocument.Statement;
    assert.equal(trust.length, 1);
    assert.deepEqual(trust[0].Principal, { Federated: { Ref: providerId } });
    const conditions = trust[0].Condition.StringEquals;
    assert.equal(conditions['token.actions.githubusercontent.com:aud'], 'sts.amazonaws.com');
    const subject = conditions['token.actions.githubusercontent.com:sub'];
    subjects.add(subject);
    const statements = policiesFor(id);
    const secretRead = statements.find((statement) => statement.Action === 'secretsmanager:DescribeSecret');
    assert.deepEqual(secretRead.Resource, { 'Fn::Join': ['', [
      'arn:', { Ref: 'AWS::Partition' },
      ':secretsmanager:us-east-2:111111111111:secret:guesswhossanta/sendgrid-api-key-9mUh3W',
    ]] });
    assert.ok(!statements.some((statement) => [statement.Action].flat().includes('secretsmanager:GetSecretValue')));
    if (subject === 'repo:mleefers1729@55854922/guess-whos-santa@1471782918:ref:refs/heads/main') {
      const s3 = statements.filter((statement) => [statement.Action].flat().some((action) => action.startsWith('s3:')));
      assert.ok(s3.some((statement) => [statement.Action].flat().includes('s3:PutObject')));
      assert.ok(s3.every((statement) => JSON.stringify(statement.Resource).includes('WebBucket')));
      assert.ok(!JSON.stringify(s3).includes('MediaBucket'));
      assert.ok(!JSON.stringify(s3).includes('RevealBucket'));
      assert.ok(!JSON.stringify(statements).includes('sts:AssumeRole'));
      const invalidation = statements.find((statement) => [statement.Action].flat().includes('cloudfront:CreateInvalidation'));
      assert.ok(JSON.stringify(invalidation.Resource).includes('Distribution'));
    } else {
      const assume = statements.find((statement) => statement.Action === 'sts:AssumeRole');
      assert.equal(assume.Resource.length, 4);
      assert.ok(assume.Resource.every((arn) => JSON.stringify(arn).includes('cdk-hnb659fds-')));
      assert.ok(!statements.some((statement) => [statement.Action].flat().includes('s3:PutObject')));
    }
  }
  assert.deepEqual(subjects, new Set([
    'repo:mleefers1729@55854922/guess-whos-santa@1471782918:ref:refs/heads/main',
    'repo:mleefers1729@55854922/guess-whos-santa-api@1471785145:ref:refs/heads/main',
  ]));
});

test('SPA routes work without rewriting API, media, or missing assets into HTML', () => {
  const source = readFileSync(new URL('../edge/spa.js', import.meta.url), 'utf8');
  const rewrite = (uri) => runInNewContext(`${source}; handler(event)`, { event: { request: { uri } } });
  assert.equal(rewrite('/').uri, '/index.html');
  for (const uri of ['/p/ABCDEF', '/p/ABCDEF/', '/privacy', '/terms', '/app-monitor', '/app-monitor/']) {
    assert.equal(rewrite(uri).uri, '/app.html');
  }
  for (const uri of ['/assets/missing.js', '/favicon.svg', '/assets/missing', '/robots.txt', '/sitemap.xml']) {
    assert.equal(rewrite(uri).uri, uri);
  }
  for (const uri of ['/api', '/media', '/reveals']) assert.equal(rewrite(uri).statusCode, 404);
});
