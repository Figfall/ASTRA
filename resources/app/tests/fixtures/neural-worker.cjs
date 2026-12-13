'use strict';

let active = 0;
let maximum = 0;

process.on('message', message => {
  if (message?.type !== 'translate') return;
  if (message.text === 'CRASH') process.exit(17);
  if (message.text === 'HANG') return;
  active++;
  maximum = Math.max(maximum, active);
  setTimeout(() => {
    active--;
    process.send?.({
      type: 'result', id: message.id,
      result: { text: 'ok:' + message.text, engine: 'fixture', maximumActive: maximum },
    });
  }, message.text.length % 7 + 2);
});

process.on('disconnect', () => process.exit(0));
