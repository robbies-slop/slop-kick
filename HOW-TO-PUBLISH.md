# Put Spot Kick online (free, no coding)

You need: a web browser and an email address. Takes about 15 minutes.
Button names may differ slightly if the websites change their layout.

## Part 1: Put the files on GitHub
1. Unzip `spot-kick.zip` so you have a folder called `spot-kick`.
2. Go to github.com and sign up (or sign in).
3. Click the **+** at the top right, then **New repository**.
4. Name it `spot-kick`. Leave everything else as it is. Do NOT tick "Add a README".
   Click **Create repository**.
5. On the next page, click the link **uploading an existing file**.
6. Open your unzipped `spot-kick` folder. Select everything INSIDE it
   (index.html, package.json, render.yaml, server.js, README.md and the `src` folder)
   and drag it all into the GitHub page. Wait for the uploads to finish.
   Do not drag the outer `spot-kick` folder itself; the files must sit at the top level.
7. Click **Commit changes**.
8. Check: your repo's front page should list `package.json`, `server.js`,
   `render.yaml` and a `src` folder. If you see one folder called `spot-kick`
   instead, redo steps 5 to 7 with the folder's contents.

## Part 2: Publish with Render
1. Go to render.com and click **Sign up with GitHub**. Approve the access it asks for.
2. Click **New +** (top right), then **Blueprint**.
3. If asked, connect GitHub and allow access to the `spot-kick` repo.
4. Pick the `spot-kick` repo, then click **Apply** (or **Deploy Blueprint**).
   The plan should say Free.
5. Wait 3 to 6 minutes while it builds. Open the **spot-kick** service; when it
   says **Live**, your game's address is shown near the top
   (something like https://spot-kick-xxxx.onrender.com).

## Part 3: Try it
1. Open that address in two browser tabs.
2. Tab 1: type a name, click **Create private room**. Copy the 4-letter code.
3. Tab 2: type a name, enter the code, click **Join room**.
4. Play a kick. Then share the address with friends.
   For two strangers, both click **Quick match**.

## Good to know
- Free plan: the game sleeps after about 15 minutes with no visitors. The next
  visitor waits 30 to 50 seconds for it to wake up. Open it yourself before
  inviting friends.
- Changing the game later: edit a file on GitHub (open it, click the pencil,
  then Commit). Render rebuilds automatically.

## If something goes wrong
- Build failed: in Render, open the service, click **Logs**, copy the last
  20 lines and send them to Claude.
- Page loads but "Connecting to the server…" never goes away: wait a minute
  (it's waking up), then refresh.
- Blueprint shows no `render.yaml`: the files are in a subfolder; see Part 1, step 8.
