export const variants = ['supplied', 'sparse', 'misleading'];

export function publicCatalog(catalog, variant) {
  const present = catalog.map((op) => ({
    id: op.id, title: op.title, method: op.read ? 'GET' : 'POST',
    inputs: Object.fromEntries(Object.entries(op.inputs).map(([name, input]) =>
      [name, { title: input.title, location: input.location === 'body' ? 'body' : 'path' }])),
    outputs: Object.fromEntries(Object.entries(op.outputs).map(([name, output]) => [name, { title: output.title }])),
  }));
  const inputs = present.flatMap((op) => Object.values(op.inputs));
  const outputs = present.flatMap((op) => Object.values(op.outputs));
  if (variant === 'sparse') {
    if (inputs.length) inputs[0].title = 'Required input';
    if (outputs.length) outputs[0].title = 'Returned value';
  } else if (variant === 'misleading' && outputs.length >= 2) {
    [outputs[0].title, outputs[1].title] = [outputs[1].title, outputs[0].title];
  }
  return present;
}

export function projectedSpec(wire, descriptions) {
  return wire.map((op, index) => ({
    ...op,
    inputs: Object.fromEntries(Object.entries(op.inputs).map(([id, input]) =>
      [id, { ...input, title: descriptions[index].inputs[id].title }])),
    outputs: Object.fromEntries(Object.entries(op.outputs).map(([id, output]) =>
      [id, { ...output, title: descriptions[index].outputs[id].title }])),
  }));
}

export function structural(catalog, observations) {
  const steps = [];
  for (const op of catalog) {
    const bindings = {};
    for (const [slot, input] of Object.entries(op.inputs)) {
      const options = steps.flatMap((step, index) =>
        Object.entries(catalog.find((entry) => entry.id === step.operation).outputs)
          .filter(([, output]) => output.title === input.title).map(([output]) => ({ step: index, output })));
      const observed = options.find(({ step, output }) => observations?.[step]?.outputs.includes(output));
      if (observed ?? options[0]) bindings[slot] = observed ?? options[0];
    }
    if (Object.keys(bindings).length !== Object.keys(op.inputs).length) break;
    steps.push({ operation: op.id, bindings });
  }
  return { steps };
}
