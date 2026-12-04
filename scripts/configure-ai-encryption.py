"""Initialize the private key for account-specific AI credentials without printing it."""
import argparse
import base64
import os
from pathlib import Path
import re
import secrets
import tempfile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--env-file', type=Path, default=root / 'server/.env.local')
parser.add_argument('--check', action='store_true', help='Validate only; never create or change a key.')
args = parser.parse_args()
target = args.env_file.resolve()
source = target if target.exists() else root / 'server/.env.example'
lines = source.read_text(encoding='utf-8').splitlines()
indexes = [index for index, line in enumerate(lines) if re.match(r'^\s*AI_CONFIG_ENCRYPTION_KEY\s*=', line)]
if len(indexes) > 1:
    raise SystemExit('Duplicate AI_CONFIG_ENCRYPTION_KEY entries; no changes made.')
current = lines[indexes[0]].split('=', 1)[1].strip() if indexes else ''
if len(current) >= 2 and current[0] == current[-1] and current[0] in ['"', "'"]:
    current = current[1:-1]
if current:
    try:
        decoded = base64.b64decode(current, validate=True)
        if len(decoded) != 32 or base64.b64encode(decoded).decode() != current:
            raise ValueError()
    except (ValueError, TypeError):
        raise SystemExit('Existing encryption key is invalid; no changes made. Restore the original private key before continuing.')
    print('Existing account-configuration encryption key is valid and unchanged.')
elif args.check:
    raise SystemExit('Account-configuration encryption key is missing; no changes made.')
else:
    value = 'AI_CONFIG_ENCRYPTION_KEY=' + base64.b64encode(secrets.token_bytes(32)).decode()
    if indexes:
        lines[indexes[0]] = value
    else:
        lines.append(value)
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=target.parent,
                prefix='.private-ai-', delete=False) as output:
            temporary = Path(output.name)
            output.write('\n'.join(lines) + '\n')
        if os.name != 'nt':
            temporary.chmod(0o600)
        os.replace(temporary, target)
        temporary = None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    print('Private encryption key initialized; existing configuration preserved. No credentials printed.')
