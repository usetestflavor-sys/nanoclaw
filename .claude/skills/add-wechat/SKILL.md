# Add WeChat Channel

This skill adds WeChat (微信) support to NanoClaw using the `weixin-agent-sdk`. It installs the WeChat channel code, dependencies, and guides through authentication, registration, and configuration.

## Phase 1: Pre-flight

### Check current state

Check if WeChat is already configured:

```bash
ls store/wechat-auth/.authenticated 2>/dev/null && echo "WeChat auth exists" || echo "No WeChat auth"
ls src/channels/wechat.ts 2>/dev/null && echo "WeChat code exists" || echo "No WeChat code"
```

If WeChat code already exists, skip to Phase 3 (Authentication) or Phase 4 (Registration).

## Phase 2: Apply Code Changes

### Ensure wechat remote

```bash
git remote -v
```

If no `wechat` remote exists, add it. Check for the user's fork first:

```bash
# Get the user's GitHub username from origin
GITHUB_USER=$(git remote get-url origin | sed 's/.*github.com[:/]\(.*\)\/nanoclaw.*/\1/')
git remote add wechat "git@github.com:${GITHUB_USER}/nanoclaw.git" 2>/dev/null || true
```

### Merge the skill branch

```bash
git fetch wechat wechat/main
git merge wechat/wechat/main --no-edit || {
  git checkout --theirs package-lock.json
  git add package-lock.json
  git -c core.editor=true merge --continue
}
```

This merges in:
- `src/channels/wechat.ts` (WeChatChannel class with self-registration)
- `import './wechat.js'` appended to `src/channels/index.ts`
- `weixin-agent-sdk` dependency in `package.json`
- `wx:` JID migration in `src/db.ts`

If the merge reports conflicts, resolve them by reading the conflicted files.

### Validate code changes

```bash
npm install
npm run build
```

Build must be clean before proceeding.

## Phase 3: Authentication

### Run WeChat login

WeChat uses QR code scanning for authentication. The QR code will be displayed in the terminal.

Tell the user:

> I'll start the WeChat login process. A QR code will appear in the terminal.
>
> 1. Open WeChat on your phone
> 2. Go to **Settings** > **Account Security** > **Login Devices Management** or use the **Scan** feature
> 3. Scan the QR code
> 4. Confirm login on your phone

```bash
mkdir -p store/wechat-auth store/wechat-sdk
node -e "
import('weixin-agent-sdk').then(({login}) =>
  login({log: msg => console.log(msg)})
    .then(id => {
      require('fs').writeFileSync('store/wechat-auth/.authenticated', new Date().toISOString());
      console.log('LOGIN_OK:' + id);
    })
    .catch(err => { console.error('LOGIN_FAILED:' + err.message); process.exit(1); })
)"
```

(Bash timeout: 180000ms — QR code scanning takes time)

**Important:** Set `OPENCLAW_STATE_DIR` before running if the user also has OpenClaw with WeChat:
```bash
OPENCLAW_STATE_DIR="$(pwd)/store/wechat-sdk" node -e "..."
```

### Verify authentication

```bash
test -f store/wechat-auth/.authenticated && echo "Authentication successful" || echo "Authentication failed"
```

## Phase 4: Registration

### Get the conversation ID

The user needs to send a test message first so we can discover their conversation ID.

Start a temporary listener:

```bash
OPENCLAW_STATE_DIR="$(pwd)/store/wechat-sdk" node -e "
import('weixin-agent-sdk').then(({start}) => {
  start({
    chat: async (req) => {
      console.log('CONVERSATION_ID:' + req.conversationId);
      console.log('TEXT:' + req.text);
      process.exit(0);
    }
  }, { log: () => {} }).catch(() => {});
})" &
LISTENER_PID=$!
```

Tell the user to send a message in WeChat (文件传输助手 or a group). Then read the conversation ID from the output.

Kill the listener after getting the ID:
```bash
kill $LISTENER_PID 2>/dev/null
```

### Ask configuration

AskUserQuestion: What trigger word should activate the assistant?
- **@Andy** - Default trigger
- **@Claw** - Short and easy

AskUserQuestion: What should the assistant call itself?
- **Andy** - Default name

### Register the chat

```bash
npx tsx setup/index.ts --step register \
  --jid "wx:<conversation-id>" \
  --name "wechat-self" \
  --trigger "@<trigger>" \
  --folder "wechat_main" \
  --channel wechat \
  --assistant-name "<name>" \
  --is-main \
  --no-trigger-required
```

## Phase 5: Verify

### Build and restart

```bash
npm run build
```

Restart the service:
```bash
# macOS
launchctl kickstart -k gui/$(id -u)/com.nanoclaw

# Linux
systemctl --user restart nanoclaw
```

### Test the connection

Tell the user:

> Send a message in your WeChat chat. The assistant should respond within a few seconds.

### Check logs if needed

```bash
grep -i "wechat\|wx:" logs/nanoclaw.log | tail -20
```

## Troubleshooting

### QR code expired

QR codes expire after ~60 seconds. Re-run the auth command.

### Messages not arriving

1. Check no other process is using the same WeChat SDK state:
   ```bash
   ps aux | grep weixin | grep -v grep
   ```
   Kill any conflicting processes.

2. Verify the conversation ID is correct:
   ```bash
   sqlite3 store/messages.db "SELECT jid, name FROM registered_groups WHERE jid LIKE 'wx:%'"
   ```

### Conflict with OpenClaw WeChat

NanoClaw isolates its WeChat SDK state via `OPENCLAW_STATE_DIR` pointing to `store/wechat-sdk/`. If messages still mix, ensure no stale `OPENCLAW_STATE_DIR` env var is set system-wide.

### Bot not responding

1. Auth exists: `ls store/wechat-auth/.authenticated`
2. Chat registered: `sqlite3 store/messages.db "SELECT * FROM registered_groups WHERE jid LIKE 'wx:%'"`
3. Service running: `launchctl list | grep nanoclaw` (macOS)
4. Logs: `tail -50 logs/nanoclaw.log`

## Removal

To remove WeChat integration:

1. Delete auth: `rm -rf store/wechat-auth/ store/wechat-sdk/`
2. Remove registrations: `sqlite3 store/messages.db "DELETE FROM registered_groups WHERE jid LIKE 'wx:%'"`
3. Rebuild and restart
