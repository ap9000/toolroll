# Capture screens in Canvas

On your Mac, open a local project in Canvas and choose **Set up capture**. Approve one target for that project. Choosing another replaces the previous approval.

## Capture a running app

Choose **Dev server**, enter the command, project folder, port and paths, then choose **Review**. Use `.` for the project root. Separate paths with commas, for example `/, /orders`. Check the exact Node command, working folder, local address and paths before choosing **Allow and capture**. Only approve projects you trust. The app and its dependencies can change between captures.

- Use `node server.js` or an npm script named `dev`, `preview` or `start` that runs a single Node command. Install dependencies first. Canvas runs the reviewed entry point with Toolroll’s Node. Shell syntax, npm hooks and project npm configuration do not run.
- For example, if `npm run dev` names `vite`, Canvas shows the Vite entry point with `--host 127.0.0.1 --port 5173 --strictPort` when you choose port 5173. Other commands must listen on the chosen address. Canvas sets `HOST` and `PORT`.
- Stop any other server on that port. Toolroll starts its own server, captures up to ten paths and stops the server. It refuses the console port, occupied ports and listeners it can’t identify.
- The server runs in the Mac sandbox with a read-only project, a temporary home and no outgoing network connections, even on projects with wider access. Put build caches in `process.env.TMPDIR` if needed. For Vite, set `cacheDir` to a subfolder there. Apps that need external APIs, sign-in, writes to the checkout or hot reload may not render fully.
- Chrome gets only GET responses from the approved local address. Canvas checks page requests, assets and redirects, uses a disposable browser profile and never supplies your console cookies.

## Capture static files

Choose **HTML files** to select up to ten self-contained UTF-8 pages of at most 2 MiB each. Embed styles, images and fonts. Scripts, linked stylesheets, frames, redirects and symbolic links are unsupported. Use a distinct name for each page. For example, `index.html` becomes `/` and `dist/orders.html` becomes `/orders`. The Mac renders the selected viewport offline in WebKit.

## Run again or remove access

Project approvers can use **Capture** in Canvas on Mac or iPhone, or **Capture screens** under **Project settings → Canvas** on the web. The Mac must be running Toolroll. Live capture and web or iPhone requests need Google Chrome in Applications on the Mac. They save desktop (1440 × 900) and phone (390 × 844) screens. Reopen Canvas to see the saved images.

The Mac stores the approval under `~/.config/toolroll/canvas/`, outside the project. Changing the command, package script, resolved entry point, folder, port, paths or approved HTML contents requires another review. To revoke access, open the target menu in Canvas and choose **Remove access**. Saved images stay available.

## Capture the Simulator

Choose **Recapture** on the app section on your Mac. Review the Xcode project, scheme and Simulator each time. Xcode builds can run project scripts with your Mac account’s permissions. Only confirm a project you trust. The iPhone can display saved Simulator screens.
