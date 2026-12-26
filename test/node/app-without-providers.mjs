// An example app. It needs an address on the internet that stays the same, so that an assistant such as Claude or ChatGPT can use it.
// It says only that, draws the steps as they come, and hands the person's answers back. Not a test file.
export function publish(gozar, { port, draw }) {
  const route = gozar.forward.start({ app: 'example', appName: 'Example', port, protection: 'sign-in-required',
    needs: { reach: 'internet', addressMayChange: false } });
  route.on('snapshot', ({ status, step, address, error }) => draw({ status, address: address?.url ?? null, error, step: step && {
    title: step.words.title, text: step.words.body, hint: step.words.help, field: step.words.field, link: step.link, choices: step.options, details: step.words.support,
    answer: given => route.answer(step, given ?? { approve: true }) } }));
  return route;
}
