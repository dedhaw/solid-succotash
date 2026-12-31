/**
 * The card for a question the agent asks the person: for each question its
 * choices, and a field for an answer in the person's own words.
 *
 * The agent's turn waits until this card is answered or skipped, so both must
 * always be possible while the item is `pending`.
 */
import { useId, useRef, useState } from "react";
import type { ChatQuestion, QuestionItem } from "./chat";
import { useCollapse } from "./motion";
import { rowClass } from "./ToolRows";

/** By question text: the label chosen, or a list where several may be. */
export type Answers = Record<string, string | string[]>;

/** Answers a question; `null` leaves it unanswered, and the agent goes on without. */
export type AnswerQuestion = (item: QuestionItem, answers: Answers | null) => void;

/** The daemon keeps this much of an answer. */
const MAX_ANSWER_CHARS = 2000;

/** What was picked for one question so far. */
interface Pick {
  /** Places of the options picked. */
  options: number[];
  /** "Other" is picked. */
  other: boolean;
  /** What is written for it. It stays when an option is picked instead. */
  text: string;
}

const NOTHING: Pick = { options: [], other: false, text: "" };

/**
 * The answer to one question, or null while it has none. "Other" with nothing
 * written is no answer yet, also beside options that are picked.
 */
export function answerOf(question: ChatQuestion, pick: Pick): string | string[] | null {
  const text = pick.text.trim();
  if (pick.other && text === "") return null;
  const labels = question.options
    .filter((_, index) => pick.options.includes(index))
    .map((option) => option.label);
  const all = pick.other ? [...labels, text] : labels;
  if (all.length === 0) return null;
  return question.multi_select ? all : (all[0] ?? null);
}

function QuestionFields({
  question,
  pick,
  onPick,
}: {
  question: ChatQuestion;
  pick: Pick;
  onPick: (pick: Pick) => void;
}) {
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const many = question.multi_select;
  const type = many ? "checkbox" : "radio";

  const toggle = (index: number) => {
    if (!many) onPick({ ...pick, options: [index], other: false });
    else {
      const on = pick.options.includes(index);
      onPick({
        ...pick,
        options: on ? pick.options.filter((each) => each !== index) : [...pick.options, index],
      });
    }
  };
  const setOther = (other: boolean) =>
    onPick({ ...pick, other, options: many ? pick.options : [] });

  return (
    <fieldset className="ag-question">
      <legend className="ag-question-text">
        {question.header ? <span className="ag-question-head">{question.header}</span> : null}
        {question.question}
        {many ? <span className="ag-question-many"> (any number)</span> : null}
      </legend>
      {question.options.map((option, index) => (
        // The options never change while the question waits: the index is a stable key.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <label key={index} className="ag-choice">
          <input
            type={type}
            name={id}
            checked={pick.options.includes(index)}
            aria-describedby={option.description ? `${id}-${index}` : undefined}
            onChange={() => toggle(index)}
          />
          <span className="ag-choice-text">
            <span className="ag-choice-label">{option.label}</span>
            {option.description ? (
              <span className="ag-choice-what" id={`${id}-${index}`} aria-hidden="true">
                {option.description}
              </span>
            ) : null}
          </span>
        </label>
      ))}
      <div className="ag-choice ag-choice-other">
        <label className="ag-choice-pick">
          <input
            type={type}
            name={id}
            checked={pick.other}
            onChange={(event) => setOther(event.target.checked)}
            // Picked with the pointer or Space, not on the way past with the arrows.
            onClick={(event) => {
              if (event.detail > 0 && event.currentTarget.checked) field.current?.focus();
            }}
          />
          <span className="ag-choice-label">Other</span>
        </label>
        <input
          ref={field}
          type="text"
          className="ag-approval-reason"
          value={pick.text}
          maxLength={MAX_ANSWER_CHARS}
          placeholder="Your own answer"
          aria-label={`Your own answer: ${question.question}`}
          autoComplete="off"
          onChange={(event) => {
            const text = event.target.value;
            // Writing something picks it; an emptied field is no answer.
            const other = text.trim() !== "";
            onPick({ text, other, options: other && !many ? [] : pick.options });
          }}
        />
      </div>
    </fieldset>
  );
}

/**
 * Questions the agent put to the person. Pending, a card: Answer once every
 * question has one (Enter in a field does too), or Skip. The card does not
 * take the keyboard by itself. Answered, the questions with what was
 * answered; skipped or withdrawn, "Not answered".
 */
export function QuestionRow({
  item,
  fresh,
  harness,
  onAnswer,
}: {
  item: QuestionItem;
  fresh: boolean;
  harness: string;
  onAnswer: AnswerQuestion;
}) {
  const element = useRef<HTMLDivElement>(null);
  const [picks, setPicks] = useState<Record<number, Pick>>({});
  useCollapse(element, item.status);

  const answers: Answers = {};
  let complete = true;
  for (const [index, question] of item.questions.entries()) {
    const answer = answerOf(question, picks[index] ?? NOTHING);
    if (answer === null) complete = false;
    else answers[question.question] = answer;
  }

  if (item.status !== "pending") {
    return (
      <div ref={element} className={rowClass("ag-approval", fresh, "ag-done")}>
        {item.questions.map((question, index) => {
          const given = item.answers[question.question]?.join(", ");
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the questions never change
            <div key={index} className="ag-answered ag-asked" data-state={item.status}>
              <span className="ag-dot" />
              <span className="ag-asked-text">
                <span className="ag-asked-question">{question.question}</span>{" "}
                <span className="ag-asked-answer">{given ?? "Not answered"}</span>
              </span>
            </div>
          );
        })}
      </div>
    );
  }
  const title = item.questions.length === 1 ? "a question" : "some questions";
  return (
    <div ref={element} className={rowClass("ag-approval", fresh)}>
      <form
        className="ag-approval-card"
        aria-label={`${harness} asks ${title}`}
        data-question="pending"
        onSubmit={(event) => {
          event.preventDefault();
          if (complete) onAnswer(item, answers);
        }}
      >
        <div className="ag-approval-text ag-approval-wide">
          <span className="ag-approval-title">
            {harness} asks {title}
          </span>
          {item.questions.map((question, index) => (
            <QuestionFields
              // biome-ignore lint/suspicious/noArrayIndexKey: the questions never change
              key={index}
              question={question}
              pick={picks[index] ?? NOTHING}
              onPick={(pick) => setPicks((all) => ({ ...all, [index]: pick }))}
            />
          ))}
        </div>
        <div className="ag-approval-btns">
          <button
            type="button"
            className="ag-btn"
            title="The agent goes on without an answer"
            onClick={() => onAnswer(item, null)}
          >
            Skip
          </button>
          <button type="submit" className="ag-btn ag-btn-primary" disabled={!complete}>
            Answer
          </button>
        </div>
      </form>
    </div>
  );
}
