// Load the same modules as an installed setup worker before a test submits its request.
import "../../dist/status-worker-child.js";
import "../../dist/agent-pty.js";
process.send("ready");
