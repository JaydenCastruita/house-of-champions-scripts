const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function createContext() {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'Code.js'), 'utf8'), context);
  return context;
}

test('mobile setup creates controls and one trigger without disturbing scheduled updates', () => {
  const context = createContext();
  const checkbox = { getCriteriaType: () => 'CHECKBOX' };
  const values = [
    ['Update', 'Run', 'Status'],
    ['Trade tracker and waiver leaders', false, 'Setup required'],
    ['Projected rookie draft order', false, 'Setup required'],
  ];
  let validations = [[null], [null]];
  const sheet = {
    getRange(row, column, height, width) {
      if (row === 1 && column === 1 && height === 3 && width === 3) {
        return { getValues: () => values };
      }
      if (row === 2 && column === 2 && height === 2 && width === 1) {
        return {
          insertCheckboxes() { validations = [[checkbox], [checkbox]]; },
          getDataValidations: () => validations,
        };
      }
      if (row === 2 && column === 3 && height === 2 && width === 1) {
        return { setValues(rows) { values[1][2] = rows[0][0]; values[2][2] = rows[1][0]; } };
      }
      throw new Error('Unexpected range');
    },
  };
  let created = false, triggerCreations = 0;
  const ss = { getSheetByName: () => created ? sheet : null, toast() {} };
  const triggers = [{ getHandlerFunction: () => 'updateTradeHistory' }];
  context.SpreadsheetApp = { getActiveSpreadsheet: () => ss, DataValidationCriteria: { CHECKBOX: 'CHECKBOX' } };
  context.writeTable_ = () => { created = true; return sheet; };
  context.ScriptApp = {
    getProjectTriggers: () => triggers,
    newTrigger(handler) {
      assert.equal(handler, 'handleMobileUpdate');
      return {
        forSpreadsheet(target) {
          assert.equal(target, ss);
          return { onEdit: () => ({ create() {
            triggerCreations++;
            triggers.push({ getHandlerFunction: () => handler });
          } }) };
        },
      };
    },
    deleteTrigger(trigger) { triggers.splice(triggers.indexOf(trigger), 1); },
  };
  vm.runInContext('setupMobileUpdates(); setupMobileUpdates(); removeTriggers();', context);
  assert.equal(triggerCreations, 1);
  assert.deepEqual(triggers.map(t => t.getHandlerFunction()), ['handleMobileUpdate']);
  assert.deepEqual(values.slice(1).map(row => row[2]), ['Ready', 'Ready']);
});

test('auto-update replaces an existing schedule with one 30-minute trigger and preserves mobile updates', () => {
  const context = createContext();
  const triggers = [
    { getHandlerFunction: () => 'updateTradeHistory', schedule: 'daily' },
    { getHandlerFunction: () => 'handleMobileUpdate' },
  ];
  context.ScriptApp = {
    getProjectTriggers: () => [...triggers],
    deleteTrigger(trigger) { triggers.splice(triggers.indexOf(trigger), 1); },
    newTrigger(handler) {
      return { timeBased: () => ({
        everyMinutes(minutes) {
          return { create() { triggers.push({ getHandlerFunction: () => handler, schedule: minutes }); } };
        },
      }) };
    },
  };
  vm.runInContext('installAutoUpdateTrigger(); installAutoUpdateTrigger()', context);
  assert.deepEqual(triggers.map(t => [t.getHandlerFunction(), t.schedule]), [
    ['handleMobileUpdate', undefined], ['updateTradeHistory', 30],
  ]);
  vm.runInContext('removeTriggers()', context);
  assert.deepEqual(triggers.map(t => t.getHandlerFunction()), ['handleMobileUpdate']);
});

test('mobile setup refuses to overwrite a different existing sheet', () => {
  const context = createContext();
  const sheet = { getRange: () => ({
    getValues: () => [['Other', '', ''], ['', '', ''], ['', '', '']],
    getDataValidations: () => [[null], [null]],
  }) };
  context.SpreadsheetApp = {
    getActiveSpreadsheet: () => ({ getSheetByName: () => sheet }),
    DataValidationCriteria: { CHECKBOX: 'CHECKBOX' },
  };
  assert.throws(() => vm.runInContext('setupMobileUpdates()', context), /Rename it before setup/);
});

test('mobile checkboxes run the requested action and show completion or failure', () => {
  const context = createContext();
  const statuses = [], resets = [], actions = [], released = [];
  let error;
  const sheet = {
    getName: () => 'Mobile Updates',
    getRange: (row, column) => {
      assert.equal(column, 3);
      return { setValue: value => statuses.push([row, value]) };
    },
  };
  const lock = { tryLock: () => true, releaseLock: () => released.push(true) };
  context.LockService = { getScriptLock: () => lock };
  context.SpreadsheetApp = { flush() {} };
  context.Utilities = { formatDate: () => 'time' };
  context.updateTradeHistory = () => { actions.push('tracker'); };
  context.buildProjectedPicks = () => { actions.push('draft'); if (error) throw error; };
  function event(row) {
    return {
      value: 'TRUE',
      source: { getSpreadsheetTimeZone: () => 'America/Chicago' },
      range: {
        getSheet: () => sheet, getRow: () => row, getColumn: () => 2,
        getNumRows: () => 1, getNumColumns: () => 1,
        setValue: value => resets.push([row, value]),
      },
    };
  }
  context.handleMobileUpdate(event(2));
  context.handleMobileUpdate(event(3));
  error = new Error('Sleeper unavailable');
  assert.throws(() => context.handleMobileUpdate(event(3)), /Sleeper unavailable/);
  assert.deepEqual(actions, ['tracker', 'draft', 'draft']);
  assert.deepEqual(resets, [[2, false], [3, false], [3, false]]);
  assert.deepEqual(statuses, [
    [2, 'Running since time'], [2, 'Completed at time'],
    [3, 'Running since time'], [3, 'Completed at time'],
    [3, 'Running since time'], [3, 'Failed: Sleeper unavailable'],
  ]);
  assert.equal(released.length, 3);
});

test('mobile updates ignore unrelated edits and report when another mobile update is running', () => {
  const context = createContext();
  const statuses = [], resets = [];
  const sheet = { getName: () => 'Mobile Updates', getRange: () => ({ setValue: value => statuses.push(value) }) };
  const range = {
    getSheet: () => sheet, getRow: () => 2, getColumn: () => 2,
    getNumRows: () => 1, getNumColumns: () => 1, setValue: value => resets.push(value),
  };
  context.LockService = { getScriptLock: () => ({ tryLock: () => false }) };
  context.handleMobileUpdate({ value: 'FALSE', range });
  context.handleMobileUpdate({ value: 'TRUE', range: { ...range, getColumn: () => 1 } });
  context.handleMobileUpdate({ value: 'TRUE', range });
  assert.deepEqual(resets, [false]);
  assert.deepEqual(statuses, ['Another mobile update is running. Please try again.']);
});
