# House of Champions Scripts

Google Apps Script tools for the House of Champions Sleeper dynasty league.

## Configure the Sleeper league

Copy `SleeperLeagueConfig.js.template` to `SleeperLeagueConfig.js` and replace
the placeholder with your Sleeper league ID. The config file is excluded from
Git, but remains available to `clasp` when pushing the Apps Script project.
Keep the real ID in that local file rather than in tracked source.

## Run tests

```sh
node --test tests/*.test.js
```
