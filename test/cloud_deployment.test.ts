import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';

describe('Phase 6: Cloud Deployment & Containerization', () => {
  const rootDir = process.cwd();

  describe('Docker Infrastructure', () => {
    const dockerfileContent = fs.readFileSync(path.join(rootDir, 'docker', 'Dockerfile'), 'utf-8');

    it('enforces multi-stage build architecture in Dockerfile', () => {
      expect(dockerfileContent).toContain('FROM node:22-bookworm-slim AS builder');
      expect(dockerfileContent).toContain('FROM node:22-bookworm-slim AS runner');
      expect(dockerfileContent).toContain('COPY --from=builder');
    });

    it('enforces zero-trust container security (non-root user)', () => {
      expect(dockerfileContent).toContain('USER node');
      expect(dockerfileContent).toContain('chown -R node:node /app');
    });

    it('declares expected port and healthcheck probes', () => {
      expect(dockerfileContent).toContain('EXPOSE 8787');
      expect(dockerfileContent).toContain('HEALTHCHECK');
      expect(dockerfileContent).toContain('/api/health');
    });

    it('validates production docker-compose.yml structure', () => {
      const composeRaw = fs.readFileSync(path.join(rootDir, 'docker', 'docker-compose.yml'), 'utf-8');
      const compose = parseYaml(composeRaw) as any;

      expect(compose.services).toBeDefined();
      expect(compose.services.agent).toBeDefined();
      expect(compose.services.mnemory).toBeDefined();
      expect(compose.services.redis).toBeDefined();
      expect(compose.services.tunnel).toBeDefined();

      // Ports and dependencies
      expect(compose.services.agent.ports).toContain('8787:8787');
      expect(compose.services.agent.depends_on.mnemory).toBeDefined();
      expect(compose.services.agent.depends_on.redis).toBeDefined();
      expect(compose.services.mnemory.ports).toContain('8050:8050');
      expect(compose.services.redis.ports).toContain('6379:6379');
    });

    it('validates development docker-compose.dev.yml structure', () => {
      const devComposeRaw = fs.readFileSync(path.join(rootDir, 'docker', 'docker-compose.dev.yml'), 'utf-8');
      const devCompose = parseYaml(devComposeRaw) as any;

      expect(devCompose.services['agent-dev']).toBeDefined();
      expect(devCompose.services['agent-dev'].command).toBe('pnpm run server:watch');
      expect(devCompose.services.mnemory).toBeDefined();
      expect(devCompose.services.redis).toBeDefined();
    });

    it('validates .dockerignore exclusions', () => {
      const ignoreContent = fs.readFileSync(path.join(rootDir, 'docker', '.dockerignore'), 'utf-8');
      expect(ignoreContent).toContain('node_modules');
      expect(ignoreContent).toContain('.env');
      expect(ignoreContent).toContain('dist');
      expect(ignoreContent).toContain('.git');
    });
  });

  describe('Google Cloud Run Manifests', () => {
    const serviceYamlRaw = fs.readFileSync(path.join(rootDir, 'deploy', 'cloudrun', 'service.yaml'), 'utf-8');

    it('validates Knative v1 service definition', () => {
      const manifest = parseYaml(serviceYamlRaw) as any;
      expect(manifest.apiVersion).toBe('serving.knative.dev/v1');
      expect(manifest.kind).toBe('Service');
      expect(manifest.metadata.name).toBe('agent-pipeline');

      const container = manifest.spec.template.spec.containers[0];
      expect(container.ports[0].containerPort).toBe(8787);
      expect(container.resources.limits.cpu).toBe('2');
      expect(container.resources.limits.memory).toBe('2Gi');
      expect(container.livenessProbe.httpGet.path).toBe('/api/health');
      expect(container.startupProbe.httpGet.path).toBe('/api/health');
    });

    it('verifies deploy.sh executable shell script', () => {
      const deploySh = fs.readFileSync(path.join(rootDir, 'deploy', 'cloudrun', 'deploy.sh'), 'utf-8');
      expect(deploySh).toContain('#!/usr/bin/env bash');
      expect(deploySh).toContain('gcloud builds submit');
      expect(deploySh).toContain('gcloud run services replace');
    });
  });

  describe('PaaS Configurations (Railway & Fly.io)', () => {
    it('validates railway.toml configuration', () => {
      const tomlContent = fs.readFileSync(path.join(rootDir, 'deploy', 'railway', 'railway.toml'), 'utf-8');
      expect(tomlContent).toContain('dockerfilePath = "docker/Dockerfile"');
      expect(tomlContent).toContain('healthcheckPath = "/api/health"');
      expect(tomlContent).toContain('SERVER_PORT = "8787"');
    });

    it('validates fly.toml configuration', () => {
      const flyContent = fs.readFileSync(path.join(rootDir, 'deploy', 'fly', 'fly.toml'), 'utf-8');
      expect(flyContent).toContain('app = "agent-pipeline"');
      expect(flyContent).toContain('internal_port = 8787');
      expect(flyContent).toContain('path = "/api/health"');
      expect(flyContent).toContain('source = "agent_pipeline_data"');
    });
  });

  describe('Kubernetes Manifests (k8s)', () => {
    it('validates configmap.yaml', () => {
      const raw = fs.readFileSync(path.join(rootDir, 'deploy', 'k8s', 'configmap.yaml'), 'utf-8');
      const manifest = parseYaml(raw) as any;
      expect(manifest.apiVersion).toBe('v1');
      expect(manifest.kind).toBe('ConfigMap');
      expect(manifest.data.SERVER_PORT).toBe('8787');
      expect(manifest.data.NODE_ENV).toBe('production');
    });

    it('validates deployment.yaml security context and probes', () => {
      const raw = fs.readFileSync(path.join(rootDir, 'deploy', 'k8s', 'deployment.yaml'), 'utf-8');
      const manifest = parseYaml(raw) as any;
      expect(manifest.apiVersion).toBe('apps/v1');
      expect(manifest.kind).toBe('Deployment');

      const podSpec = manifest.spec.template.spec;
      expect(podSpec.securityContext.runAsNonRoot).toBe(true);

      const container = podSpec.containers[0];
      expect(container.ports[0].containerPort).toBe(8787);
      expect(container.livenessProbe.httpGet.path).toBe('/api/health');
      expect(container.readinessProbe.httpGet.path).toBe('/api/health');
      expect(container.startupProbe.httpGet.path).toBe('/api/health');
    });

    it('validates service.yaml ClusterIP definition', () => {
      const raw = fs.readFileSync(path.join(rootDir, 'deploy', 'k8s', 'service.yaml'), 'utf-8');
      const manifest = parseYaml(raw) as any;
      expect(manifest.apiVersion).toBe('v1');
      expect(manifest.kind).toBe('Service');
      expect(manifest.spec.type).toBe('ClusterIP');
      expect(manifest.spec.ports[0].port).toBe(8787);
    });

    it('validates ingress.yaml routing and TLS configuration', () => {
      const raw = fs.readFileSync(path.join(rootDir, 'deploy', 'k8s', 'ingress.yaml'), 'utf-8');
      const manifest = parseYaml(raw) as any;
      expect(manifest.apiVersion).toBe('networking.k8s.io/v1');
      expect(manifest.kind).toBe('Ingress');
      expect(manifest.spec.tls[0].hosts).toContain('agent.corp.local');
      expect(manifest.spec.rules[0].http.paths[0].backend.service.port.number).toBe(8787);
    });
  });
});
