import {expect,test} from 'bun:test';
import * as policy from '../src/restricted-tables.js';

test('a restriction follows view dependencies without hiding unrelated views',()=>{
  const projection=new Set(['id','config']);
  const restricted=new Map([['preferences',projection]]);
  const views=[
    {name:'second',sql:'CREATE VIEW second AS SELECT * FROM first_view'},
    {name:'unrelated',sql:'CREATE VIEW unrelated AS SELECT * FROM public_preferences'},
    {name:'first_view',sql:'CREATE VIEW first_view AS SELECT * FROM main."Preferences"'},
  ];
  const result=policy.withRestrictedViews(restricted,views);
  expect([...result.keys()].sort()).toEqual(['first_view','preferences','second']);
  expect(result.get('preferences')).toEqual(projection);
  expect(result.get('second').size).toBe(0);
  expect([...restricted.keys()]).toEqual(['preferences']);
});

test('policy ignores SQL comments and recognizes SQLite quoted identifiers',()=>{
  const tables=new Map([['preferences',new Set(['id'])],['daily view',new Set()]]);
  expect(policy.mentionsRestricted('SELECT * FROM /* " */ [Preferences]',tables)).toBe(true);
  expect(policy.mentionsRestricted("SELECT * FROM 'daily view'",tables)).toBe(true);
  expect(policy.mentionsRestricted('SELECT * FROM articles -- preferences',tables)).toBe(false);
});
