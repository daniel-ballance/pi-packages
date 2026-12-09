# Configure T3 on each machine

T3 Code discovers `claude-subscription` through the installed root package, so no provider launch argument is needed to use Pi's native prompt.

If you keep an explicit provider in `providerInstances.pi.config.launchArgs`, it must name the **same file** the package loads. Loading a second copy registers duplicate tools and can stop Pi from starting. Back up your T3 settings before changing them.

Run this from the root of the copy Pi actually loads, not from a development worktree:

```sh
node scripts/root-package.mjs --t3-launch-args
```

Use the printed argument. For a Git install, the default clone is under `~/.pi/agent/git/github.com/daniel-ballance/pi-packages`. Run `pi update git:github.com/daniel-ballance/pi-packages` to update it in place. If you remove or move the clone, remove the argument or point it at the new install. See [`global/README.md`](../global/README.md) for checkout and Git installs.
