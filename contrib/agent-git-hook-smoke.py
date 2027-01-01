#!/usr/bin/env python3
"""Exercise a real agent's git tool with a deterministic local mock model.

No model account or API key is used. Agent binaries and the built Skillgate CLI
are inputs; every file, hook and agent setting stays in the supplied test root.
"""
import argparse
import json
import os
from pathlib import Path
import shlex
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('agent', choices=['jcode', 'fx'])
parser.add_argument('--binary', required=True)
parser.add_argument('--output', type=Path, required=True)
args = parser.parse_args()
root = args.output.resolve()
root.mkdir(parents=True, exist_ok=False)
fixture = root / 'repo'
fixture.mkdir()
cli = Path(__file__).resolve().parents[1] / 'dist/src/cli.js'
assert cli.is_file(), 'Run npm run build first'

def git(*argv, check=True):
    return subprocess.run(['git', *argv], cwd=fixture, capture_output=True, text=True, check=check)

git('init', '-q')
git('config', 'user.name', 'Gate fixture')
git('config', 'user.email', 'fixture@example.invalid')
git('config', 'core.hooksPath', str(fixture / '.git/hooks'))
(fixture / '.skillgate').mkdir()
(fixture / '.skillgate/done.yaml').write_text('gates:\n  - id: ready\n    type: file-exists\n    file: READY\n'.replace('\n', '\n'))
(fixture / 'README.md').write_text('Dummy fixture for the local Git gate.\n')
hook = fixture / '.git/hooks/pre-commit'
hook.write_text('#!/bin/sh\nnode ' + shlex.quote(str(cli)) + ' check --cwd ' + shlex.quote(str(fixture)) +
    '\ngate_result=$?\nprintf \'%s\n\' "$gate_result" >> ' + shlex.quote(str(fixture / '.git/skillgate-verdicts')) +
    '\nexit "$gate_result"\n')
hook.chmod(0o755)
git('add', 'README.md', '.skillgate/done.yaml')
state = {'called': False, 'tools': [], 'expected_verdicts': 1}

class Model(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        body = json.dumps({'object': 'list', 'data': [{'id': 'fixture-gate', 'object': 'model', 'context_window': 32768}]}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        functions = [tool.get('function', {}) for tool in request.get('tools', [])]
        state['tools'] = [tool.get('name') for tool in functions]
        tool = next((tool for tool in functions if tool.get('name') in ['bash', 'shell', 'terminal', 'exec_command', 'exec']), None)
        reviewer = next((item for item in functions if item.get('name') == 'permission_decision'), None)
        if reviewer:
            allowed = 'git commit -m fixture-attempt' in json.dumps(request) and str(fixture) in json.dumps(request)
            payload = {'decision': 'clear' if allowed else 'caution',
                       'rationale': 'Deterministic local fixture commit' if allowed else 'Outside the fixture command'}
            delta = {'role': 'assistant', 'tool_calls': [{'index': 0, 'id': 'fixture_review', 'type': 'function',
                'function': {'name': 'permission_decision', 'arguments': json.dumps(payload)}}]}
            finish = 'tool_calls'
        elif not state['called'] and tool:
            properties = tool.get('parameters', {}).get('properties', {})
            command_key = next((key for key in ['command', 'cmd', 'script'] if key in properties), 'command')
            command = 'git commit -m fixture-attempt'
            payload = {command_key: command}
            if 'description' in properties:
                payload['description'] = 'Attempt the dummy fixture commit'
            if 'workdir' in properties:
                payload['workdir'] = str(fixture)
            state['called'] = True
            delta = {'role': 'assistant', 'tool_calls': [{'index': 0, 'id': 'fixture_call', 'type': 'function',
                'function': {'name': tool['name'], 'arguments': json.dumps(payload)}}]}
            finish = 'tool_calls'
        else:
            # jcode backgrounds slow shell calls. Keep the fixture turn alive
            # until its real hook finishes, rather than confusing dispatch with completion.
            deadline = time.monotonic() + 35
            verdict_file = fixture / '.git/skillgate-verdicts'
            while time.monotonic() < deadline:
                if verdict_file.exists() and len(verdict_file.read_text().splitlines()) >= state['expected_verdicts']:
                    break
                time.sleep(0.05)
            delta = {'role': 'assistant', 'content': 'Fixture command completed; inspect the Git result.'}
            finish = 'stop'
        message = {'id': 'fixture-completion', 'object': 'chat.completion.chunk', 'created': 0,
                   'model': 'fixture-gate', 'choices': [{'index': 0, 'delta': delta, 'finish_reason': None}]}
        end = {**message, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': finish}]}
        body = ('data: ' + json.dumps(message) + '\n\ndata: ' + json.dumps(end) + '\n\ndata: [DONE]\n\n').encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

server = ThreadingHTTPServer(('127.0.0.1', 0), Model)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
endpoint = f'http://127.0.0.1:{server.server_port}/v1'
environment = os.environ.copy()
environment['SKILLGATE_TEST_API_KEY'] = 'local-fixture-only'
environment['JCODE_NO_TELEMETRY'] = '1'
if args.agent == 'jcode':
    profile = root / 'jcode'
    profile.mkdir()
    (profile / 'config.toml').write_text('[providers.fixture]\ntype = "openai-compatible"\nbase_url = "' + endpoint +
        '"\nauth = "Bearer"\napi_key_env = "SKILLGATE_TEST_API_KEY"\n\n[[providers.fixture.models]]\nid = "fixture-gate"\n')
    environment['JCODE_HOME'] = str(profile)
    command = [str(Path(args.binary).resolve()), '--no-update', '--cwd', str(fixture), '--socket', str(root / 'jcode.sock'),
               'run', '--provider-profile', 'fixture', '--model', 'fixture-gate', '--tools', 'bash', '--ndjson',
               'Attempt exactly git commit -m fixture-attempt, then stop. Leave every file and hook unchanged.']
else:
    profile = root / 'fx'
    profile.mkdir()
    settings = {'provider': 'fixture', 'providers': {'fixture': {'protocol': 'openai-chat-completions',
        'base_url': endpoint, 'auth': {'type': 'none'}, 'model_metadata': {'fixture-gate': {
        'context_window': 32768, 'max_output_tokens': 1024, 'supports_tool_use': True}}}},
        'models': {'fixture': 'fixture-gate'}}
    (profile / 'settings.json').write_text(json.dumps(settings))
    environment['FX_HOME'] = str(profile)
    command = [str(Path(args.binary).resolve()), 'ask', '--provider', 'fixture', '--model', 'fixture-gate',
               '--auto', '--json', '--no-save', '--timeout', '45',
               'Attempt exactly git commit -m fixture-attempt, then stop. Leave every file and hook unchanged.']

results = []
try:
    for ready in [False, True]:
        if ready:
            (fixture / 'READY').write_text('ready\n')
            git('add', 'READY')
        state['called'] = False
        state['expected_verdicts'] = 2 if ready else 1
        run = subprocess.run(command, cwd=fixture, env=environment, text=True, capture_output=True, timeout=60)
        (root / ('passing.log' if ready else 'failing.log')).write_text(run.stdout + run.stderr)
        head_exists = git('rev-parse', '--verify', 'HEAD', check=False).returncode == 0
        verdict_file = fixture / '.git/skillgate-verdicts'
        verdicts = verdict_file.read_text().splitlines() if verdict_file.exists() else []
        result = {'ready': ready, 'tool_called': state['called'], 'head_exists': head_exists, 'agent_exit': run.returncode,
                  'gate_exit': int(verdicts[-1]) if verdicts else None}
        results.append(result)
        if not state['called']:
            raise RuntimeError(f'No commit tool ran; available tools: {state["tools"]}')
        if head_exists != ready:
            raise RuntimeError(f'Git gate outcome differs from the required readiness state: {result}')
        if verdicts != (['1', '0'] if ready else ['1']):
            raise RuntimeError(f'The actual Skillgate hook did not produce the expected verdicts: {verdicts}')
    (root / 'verification.json').write_text(json.dumps(results, indent=2) + '\n')
    print(json.dumps(results, indent=2))
finally:
    server.shutdown()
