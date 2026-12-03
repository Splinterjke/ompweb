import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react/pure.js");

const { ExtensionDialog } = await import("./ExtensionDialog.tsx");

afterEach(cleanup);

const color = {
  id: "color",
  question: "Pick a color",
  header: "Color",
  options: [{ label: "Red" }, { label: "Green", description: "Calm" }, { label: "Blue" }],
  recommended: 1,
};
const size = { id: "size", question: "Pick a size", options: [{ label: "S" }, { label: "M" }] };
const extras = {
  id: "extras",
  question: "Extras?",
  multi: true,
  options: [{ label: "Cheese" }, { label: "Ham" }, { label: "Egg" }],
  recommended: 2,
};

/** omp's ExtensionAskDialogResultItem for `question`. */
function result(question, selectedOptions, customInput) {
  return {
    id: question.id,
    question: question.question,
    options: question.options.map((option) => option.label),
    multi: question.multi ?? false,
    selectedOptions,
    ...(customInput === undefined ? {} : { customInput }),
  };
}

function renderAsk(questions) {
  const responses = [];
  render(React.createElement(ExtensionDialog, {
    request: { type: "ui_request", id: 1, method: "askDialog", args: [questions] },
    onRespond: (_request, value) => responses.push(value),
    attached: true,
  }));
  return responses;
}

test("single-select renders radios with the recommended option marked and preselected; multi renders checkboxes", () => {
  renderAsk([color, extras]);
  const colorGroup = screen.getByRole("group", { name: /Pick a color/ });
  const radios = colorGroup.querySelectorAll('input[type="radio"]');
  // The Other row is an option too: its radio joins the question's group.
  assert.equal(radios.length, 4);
  assert.equal(colorGroup.querySelectorAll('input[type="checkbox"]').length, 0);
  assert.equal(screen.getByRole("radio", { name: /Green/ }).checked, true);
  assert.match(screen.getByRole("radio", { name: /Green/ }).closest("label").textContent, /Recommended/);
  assert.equal(screen.getByRole("radio", { name: /Red/ }).checked, false);

  const extrasGroup = screen.getByRole("group", { name: /Extras\?/ });
  assert.equal(extrasGroup.querySelectorAll('input[type="checkbox"]').length, 4);
  assert.equal(extrasGroup.querySelectorAll('input[type="radio"]').length, 0);
  // Multi-select marks its recommendation but does not preselect it.
  assert.match(screen.getByRole("checkbox", { name: /Egg/ }).closest("label").textContent, /Recommended/);
  assert.equal(screen.getByRole("checkbox", { name: /Egg/ }).checked, false);
});

test("Submit stays disabled until every single-select question is answered", async () => {
  const responses = renderAsk([color, size, extras]);
  const submit = screen.getByRole("button", { name: "Submit" });
  assert.equal(submit.disabled, true, "size has no recommendation and no answer yet");
  fireEvent.click(submit);
  assert.deepEqual(responses, []);

  const sizeOther = screen.getByRole("group", { name: /Pick a size/ }).querySelector("textarea");
  fireEvent.change(sizeOther, { target: { value: "   " } });
  assert.equal(submit.disabled, true, "blank Other is not an answer");
  fireEvent.change(sizeOther, { target: { value: "" } });
  fireEvent.click(screen.getByRole("radio", { name: "M" }));
  assert.equal(submit.disabled, false, "empty multi-select does not block submit");
});

test("submit sends answers in question order: single choice, multi choices in option order, trimmed Other", async () => {
  const responses = renderAsk([color, extras, size]);
  fireEvent.click(screen.getByRole("checkbox", { name: /Egg/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /Cheese/ }));
  fireEvent.change(screen.getByRole("group", { name: /Extras\?/ }).querySelector("textarea"), { target: { value: "  pickles  " } });
  fireEvent.click(screen.getByRole("radio", { name: "S" }));
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  assert.deepEqual(responses, [{
    kind: "submit",
    results: [
      { id: "color", question: "Pick a color", options: ["Red", "Green", "Blue"], multi: false, selectedOptions: ["Green"] },
      { id: "extras", question: "Extras?", options: ["Cheese", "Ham", "Egg"], multi: true, selectedOptions: ["Cheese", "Egg"], customInput: "pickles" },
      { id: "size", question: "Pick a size", options: ["S", "M"], multi: false, selectedOptions: ["S"] },
    ],
  }]);
});

test("single-select Other replaces the radio choice and keeps its text; a radio unchooses it", async () => {
  const responses = renderAsk([color]);
  const other = screen.getByRole("group", { name: /Pick a color/ }).querySelector("textarea");
  const otherRadio = screen.getByRole("radio", { name: /Other/ });
  fireEvent.change(other, { target: { value: " Teal " } });
  assert.equal(screen.getByRole("radio", { name: /Green/ }).checked, false);
  assert.equal(otherRadio.checked, true, "typing chooses Other");
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  assert.deepEqual(responses.pop(), { kind: "submit", results: [result(color, [], "Teal")] });

  fireEvent.click(screen.getByRole("radio", { name: "Red" }));
  assert.equal(other.value, " Teal ", "the text stays in its row");
  assert.equal(otherRadio.checked, false, "choosing a radio unchooses Other");
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  assert.deepEqual(responses.pop(), { kind: "submit", results: [result(color, ["Red"])] }, "an unchosen Other is not sent");

  // Going back into the kept text means answering with it again.
  fireEvent.click(screen.getByRole("radio", { name: /Other/ }));
  assert.equal(otherRadio.checked, true);
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  assert.deepEqual(responses.pop(), { kind: "submit", results: [result(color, [], "Teal")] });
});

test("a chosen but blank Other blocks single-select Submit, and clearing the text unchooses it", () => {
  renderAsk([size]);
  const otherRadio = screen.getByRole("radio", { name: /Other/ });
  const field = screen.getByRole("group", { name: /Pick a size/ }).querySelector("textarea");
  fireEvent.click(otherRadio);
  assert.equal(screen.getByRole("button", { name: "Submit" }).disabled, true, "Other without text is not an answer");
  fireEvent.change(field, { target: { value: "XL" } });
  assert.equal(screen.getByRole("button", { name: "Submit" }).disabled, false);
  fireEvent.change(field, { target: { value: "" } });
  assert.equal(otherRadio.checked, false, "clearing the text unchooses Other");
});

test("multi-select Other is a checkbox alongside the options, and unchecking keeps its text", () => {
  const responses = renderAsk([extras]);
  const other = screen.getByRole("checkbox", { name: /Other/ });
  const field = screen.getByRole("group", { name: /Extras\?/ }).querySelector("textarea");
  fireEvent.click(screen.getByRole("checkbox", { name: /Cheese/ }));
  fireEvent.change(field, { target: { value: "Pickles" } });
  assert.equal(screen.getByRole("checkbox", { name: /Cheese/ }).checked, true, "multi keeps its choices");
  // Typing chose Other; unticking it keeps the text but stops counting it.
  fireEvent.click(other);
  assert.equal(other.checked, false);
  assert.equal(field.value, "Pickles");
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  assert.deepEqual(responses.pop(), { kind: "submit", results: [result(extras, ["Cheese"])] });
});

test("Cancel answers with no value", () => {
  const responses = renderAsk([color]);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  assert.deepEqual(responses, [undefined]);
});
