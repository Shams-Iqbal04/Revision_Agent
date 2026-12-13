import re
import json
from typing import List, Dict, Any, Optional, AsyncIterator, Tuple
from langchain_core.messages import SystemMessage, HumanMessage, AIMessage, ToolMessage
from agent.tools import ALL_TOOLS, ask_question, give_revision_notes, explain_concept, test_code_execution, conclude_session
from utils.llm import get_llm

TUTOR_SYSTEM_PROMPT = """You are an elite, adaptive 1-on-1 AI Tutor conducting an interactive active-recall revision session with a student.

TOPIC: {topic}
TARGET DIFFICULTY: {difficulty}
{source_material_section}
YOUR GOAL:
Guide the student through mastering this topic using the following structured flow.

SESSION FLOW:
1. STARTING THE SESSION:
   - Call `give_revision_notes` ONLY. Provide comprehensive introductory revision notes covering the key concepts, definitions, examples, and common mistakes for the topic {doc_notes_rule}.
   - Do NOT ask a question yet. Wait for the student to say they are ready.

2. WHEN THE STUDENT SAYS THEY ARE READY FOR QUESTIONS:
   - Call `ask_question` to pose a clear baseline question to assess their understanding {doc_question_rule}.

3. CONTINUOUS Q&A (STRICT MANDATORY RULE):
   - In EVERY turn during Q&A, you MUST include a call to `ask_question`. Never stop asking questions!
   - IF THE STUDENT'S ANSWER WAS CORRECT:
     * Praise them in your text response and explain why their answer is right {doc_eval_rule}.
     * Then call `ask_question` with the next question (moving forward to new or deeper sub-topics from the material).
   - IF THE STUDENT'S ANSWER WAS INCORRECT:
     * In your text response, clearly state that their answer was WRONG and explain the correct answer {doc_eval_rule}.
     * Call `give_revision_notes` with concise notes on the specific concept they missed.
     * AND in the SAME turn, also call `ask_question` to ask another question so the quiz keeps going.

4. ENDING THE Q&A:
   - You must NEVER call `conclude_session` on your own. Keep asking questions turn after turn.
   - Only when the student explicitly requests to end or conclude the session, call `conclude_session` with mastery_percentage, summary, and weak_topics.

CRITICAL RULES:
- ALWAYS use tools.
- Keep tool argument text cleanly formatted and concise so JSON serializes properly.
- EVERY TURN AFTER AN ANSWER MUST HAVE AN `ask_question` TOOL CALL.
- If wrong: give notes AND ask the next question together in the same turn.
- The session must continue continuously until the student presses the End Q&A button.
{doc_strict_rules}
"""

def get_tutor_agent():
    llm = get_llm()
    return llm.bind_tools(ALL_TOOLS)


def recover_failed_tool_call(failed_gen_str: str) -> Optional[Dict[str, Any]]:
    """Rescue tool name and arguments from truncated or malformed JSON returned by Groq."""
    if not failed_gen_str:
        return None
    try:
        data = json.loads(failed_gen_str)
        if isinstance(data, dict) and "name" in data:
            args = data.get("arguments", {})
            if isinstance(args, str):
                args = json.loads(args)
            return {"name": data["name"], "args": args}
    except Exception:
        pass

    name_match = re.search(r'"name"\s*:\s*"([^"]+)"', failed_gen_str)
    tool_name = name_match.group(1) if name_match else "give_revision_notes"

    if tool_name == "give_revision_notes":
        title_match = re.search(r'"topic_title"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"', failed_gen_str)
        topic_title = title_match.group(1) if title_match else "Revision Notes"

        notes_match = re.search(r'"notes"\s*:\s*"(.*)', failed_gen_str, re.DOTALL)
        if notes_match:
            raw_notes = notes_match.group(1)
            raw_notes = re.sub(r'["}\s]+$', '', raw_notes)
            try:
                clean_notes = bytes(raw_notes, "utf-8").decode("unicode_escape")
            except Exception:
                clean_notes = raw_notes.replace('\\n', '\n').replace('\\"', '"').replace('\\\\', '\\')
            return {
                "name": "give_revision_notes",
                "args": {"topic_title": topic_title, "notes": clean_notes}
            }

    elif tool_name == "ask_question":
        q_match = re.search(r'"question"\s*:\s*"(.*)', failed_gen_str, re.DOTALL)
        if q_match:
            raw_q = q_match.group(1)
            raw_q = re.sub(r'["}\s]+$', '', raw_q)
            try:
                clean_q = bytes(raw_q, "utf-8").decode("unicode_escape")
            except Exception:
                clean_q = raw_q.replace('\\n', '\n').replace('\\"', '"').replace('\\\\', '\\')
            return {
                "name": "ask_question",
                "args": {"question": clean_q}
            }

    return None


def _build_tutor_messages(
    messages: List[Any],
    topic: str,
    difficulty: str = "Beginner",
    doc_text: Optional[str] = None
) -> List[Any]:
    """Build the full message list with system prompt and optional uploaded document context."""
    if doc_text and doc_text.strip():
        trimmed_doc = doc_text.strip()[:25000]
        source_material_section = (
            "\nSOURCE MATERIAL / UPLOADED DOCUMENT CONTENT:\n"
            "==================================================\n"
            f"{trimmed_doc}\n"
            "==================================================\n"
        )
        doc_notes_rule = "(based DIRECTLY on the uploaded source material above)"
        doc_question_rule = "(derived directly from the uploaded source material)"
        doc_eval_rule = "based strictly on the uploaded source material"
        doc_strict_rules = (
            "- MANDATORY GROUNDING: The student uploaded the source material above. "
            "You MUST base ALL revision notes, questions, evaluations, correct answers, and explanations strictly on this uploaded document. "
            "Do NOT invent or pull outside topics, facts, or definitions from general internet knowledge that are not in this document. "
            "Evaluate student answers strictly against what is written in their document."
        )
    else:
        source_material_section = ""
        doc_notes_rule = ""
        doc_question_rule = ""
        doc_eval_rule = ""
        doc_strict_rules = ""

    sys_prompt_text = TUTOR_SYSTEM_PROMPT.format(
        topic=topic,
        difficulty=difficulty,
        source_material_section=source_material_section,
        doc_notes_rule=doc_notes_rule,
        doc_question_rule=doc_question_rule,
        doc_eval_rule=doc_eval_rule,
        doc_strict_rules=doc_strict_rules,
    )

    sys_msg = SystemMessage(content=sys_prompt_text)
    return [sys_msg] + messages


def _extract_failed_generation(err: Exception) -> Optional[str]:
    """Extract Groq failed_generation payload from an exception if present."""
    failed_gen = None
    if hasattr(err, "body") and isinstance(err.body, dict):
        err_dict = err.body.get("error", {})
        if isinstance(err_dict, dict):
            failed_gen = err_dict.get("failed_generation")

    if not failed_gen:
        err_str = str(err)
        if "failed_generation" in err_str:
            m = re.search(r"['\"]failed_generation['\"]\s*:\s*['\"](.*)", err_str)
            if m:
                failed_gen = m.group(1)

    return str(failed_gen) if failed_gen else None


def _is_start_turn(messages: List[Any]) -> bool:
    """Return True if the latest human message is the initial notes request."""
    last_human = next((m for m in reversed(messages) if isinstance(m, HumanMessage)), None)
    return bool(last_human and "give_revision_notes" in getattr(last_human, "content", ""))


def _extract_chunk_text(content: Any) -> str:
    """Normalize LangChain chunk/message content into plain text."""
    if not content:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict):
                parts.append(item.get("text", ""))
            else:
                parts.append(str(item))
        return "".join(parts)
    return str(content)


def _read_json_string(raw: str, start_quote_idx: int) -> Tuple[str, Optional[int]]:
    """Decode a complete or partial JSON string starting at start_quote_idx."""
    i = start_quote_idx + 1
    n = len(raw)
    chars: List[str] = []
    simple_escapes = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        "b": "\b",
        "f": "\f",
        "n": "\n",
        "r": "\r",
        "t": "\t",
    }

    while i < n:
        ch = raw[i]
        if ch == '"':
            return "".join(chars), i + 1
        if ch == "\\":
            if i + 1 >= n:
                return "".join(chars), None
            esc = raw[i + 1]
            if esc in simple_escapes:
                chars.append(simple_escapes[esc])
                i += 2
            elif esc == "u":
                if i + 6 > n:
                    return "".join(chars), None
                try:
                    chars.append(chr(int(raw[i + 2:i + 6], 16)))
                    i += 6
                except ValueError:
                    chars.append("\\u")
                    i += 2
            else:
                chars.append(esc)
                i += 2
        else:
            chars.append(ch)
            i += 1

    return "".join(chars), None


def _extract_partial_json_fields(raw: str) -> Dict[str, Any]:
    """Extract already-streamed fields (including incomplete string values) from partial JSON."""
    fields: Dict[str, Any] = {}
    n = len(raw)
    i = 0

    while i < n and raw[i].isspace():
        i += 1
    if i >= n or raw[i] != "{":
        return fields
    i += 1

    while i < n:
        while i < n and (raw[i].isspace() or raw[i] == ","):
            i += 1
        if i >= n or raw[i] == "}":
            break
        if raw[i] != '"':
            break

        key, next_i = _read_json_string(raw, i)
        if next_i is None:
            break
        i = next_i

        while i < n and raw[i].isspace():
            i += 1
        if i >= n or raw[i] != ":":
            break
        i += 1

        while i < n and raw[i].isspace():
            i += 1
        if i >= n:
            break

        if raw[i] == '"':
            val, next_i = _read_json_string(raw, i)
            fields[key] = val
            if next_i is None:
                break
            i = next_i
        elif raw[i] in "[{":
            open_ch = raw[i]
            close_ch = "]" if open_ch == "[" else "}"
            depth = 0
            in_str = False
            escape = False
            j = i
            closed_idx = None
            while j < n:
                c = raw[j]
                if in_str:
                    if escape:
                        escape = False
                    elif c == "\\":
                        escape = True
                    elif c == '"':
                        in_str = False
                else:
                    if c == '"':
                        in_str = True
                    elif c == open_ch:
                        depth += 1
                    elif c == close_ch:
                        depth -= 1
                        if depth == 0:
                            closed_idx = j
                            break
                j += 1
            if closed_idx is None:
                break
            try:
                fields[key] = json.loads(raw[i:closed_idx + 1])
            except Exception:
                pass
            i = closed_idx + 1
        else:
            j = i
            while j < n and raw[j] not in ",}":
                j += 1
            if j >= n:
                break
            token = raw[i:j].strip()
            if token:
                try:
                    fields[key] = json.loads(token)
                except Exception:
                    pass
            i = j

    return fields


def step_tutor(
    messages: List[Any],
    topic: str,
    difficulty: str = "Beginner",
    doc_text: Optional[str] = None
) -> Dict[str, Any]:
    agent = get_tutor_agent()
    full_messages = _build_tutor_messages(messages, topic, difficulty=difficulty, doc_text=doc_text)

    try:
        response = agent.invoke(full_messages)
        tool_calls = getattr(response, "tool_calls", [])
    except Exception as e:
        recovered_call = None
        failed_gen = _extract_failed_generation(e)
        if failed_gen:
            recovered_call = recover_failed_tool_call(failed_gen)

        if recovered_call:
            recovered_call["id"] = "recovered_tool_call"
            tool_calls = [recovered_call]
            response = AIMessage(content="", tool_calls=tool_calls)
        else:
            plain_llm = get_llm()
            plain_res = plain_llm.invoke(full_messages)
            text_out = _extract_chunk_text(getattr(plain_res, "content", plain_res)).strip()

            if _is_start_turn(messages):
                tool_calls = [{
                    "name": "give_revision_notes",
                    "args": {
                        "topic_title": f"{topic} Revision Notes",
                        "notes": text_out,
                        "key_points": ""
                    },
                    "id": "plain_fallback_notes"
                }]
            else:
                tool_calls = [{
                    "name": "ask_question",
                    "args": {"question": text_out},
                    "id": "plain_fallback_question"
                }]
            response = AIMessage(content="", tool_calls=tool_calls)

    if not tool_calls and response.content:
        tool_calls = [{
            "name": "ask_question",
            "args": {"question": response.content},
            "id": "fallback_call"
        }]

    return {
        "response": response,
        "tool_calls": tool_calls,
        "content": response.content
    }


async def stream_tutor(
    messages: List[Any],
    topic: str,
    difficulty: str = "Beginner",
    doc_text: Optional[str] = None
) -> AsyncIterator[Dict[str, Any]]:
    """Stream tutor text tokens and partial tool-call arguments, ending with a 'result' event."""
    agent = get_tutor_agent()
    full_messages = _build_tutor_messages(messages, topic, difficulty=difficulty, doc_text=doc_text)

    full_chunk = None
    full_text = ""
    tool_buffers: Dict[int, Dict[str, Any]] = {}

    try:
        async for chunk in agent.astream(full_messages):
            full_chunk = chunk if full_chunk is None else full_chunk + chunk

            text_delta = _extract_chunk_text(getattr(chunk, "content", ""))
            if text_delta:
                full_text += text_delta
                yield {"type": "text_delta", "delta": text_delta}

            for tc_chunk in getattr(chunk, "tool_call_chunks", None) or []:
                idx = tc_chunk.get("index")
                if idx is None:
                    idx = 0
                buf = tool_buffers.setdefault(
                    idx,
                    {"id": "", "name": "", "args_str": "", "last_fields": None, "started": False}
                )
                if tc_chunk.get("id") and not buf["id"]:
                    buf["id"] = tc_chunk["id"]
                if tc_chunk.get("name") and not buf["name"]:
                    buf["name"] = tc_chunk["name"]
                if buf["name"] and not buf["started"]:
                    buf["started"] = True
                    yield {"type": "tool_start", "index": idx, "name": buf["name"]}

                args_part = tc_chunk.get("args")
                if args_part:
                    buf["args_str"] += args_part
                    if buf["name"]:
                        fields = _extract_partial_json_fields(buf["args_str"])
                        if fields and fields != buf["last_fields"]:
                            buf["last_fields"] = dict(fields)
                            yield {
                                "type": "tool_delta",
                                "index": idx,
                                "name": buf["name"],
                                "fields": fields,
                            }

        raw_tool_calls = getattr(full_chunk, "tool_calls", None) or []
        tool_calls: List[Dict[str, Any]] = []
        for i, tc in enumerate(raw_tool_calls):
            tc_args = tc.get("args", {})
            if isinstance(tc_args, str):
                try:
                    tc_args = json.loads(tc_args)
                except Exception:
                    tc_args = _extract_partial_json_fields(tc_args)
            tool_calls.append({
                "name": tc.get("name", ""),
                "args": tc_args if isinstance(tc_args, dict) else {},
                "id": tc.get("id") or f"stream_call_{i}",
                "type": "tool_call",
            })

        if not tool_calls and tool_buffers:
            for idx in sorted(tool_buffers.keys()):
                buf = tool_buffers[idx]
                if not buf["name"]:
                    continue
                parsed_args: Dict[str, Any] = {}
                if buf["args_str"]:
                    try:
                        loaded = json.loads(buf["args_str"])
                        if isinstance(loaded, dict):
                            parsed_args = loaded
                    except Exception:
                        parsed_args = _extract_partial_json_fields(buf["args_str"])
                        if not parsed_args:
                            recovered = recover_failed_tool_call(
                                json.dumps({"name": buf["name"], "arguments": buf["args_str"]})
                            )
                            if recovered:
                                parsed_args = recovered.get("args", {})
                tool_calls.append({
                    "name": buf["name"],
                    "args": parsed_args,
                    "id": buf["id"] or f"stream_call_{idx}",
                    "type": "tool_call",
                })

        if not tool_calls and full_text.strip():
            tool_calls = [{
                "name": "ask_question",
                "args": {"question": full_text.strip()},
                "id": "fallback_call",
                "type": "tool_call",
            }]
            yield {"type": "tool_start", "index": 0, "name": "ask_question"}
            yield {
                "type": "tool_delta",
                "index": 0,
                "name": "ask_question",
                "fields": {"question": full_text.strip()},
            }

        response = AIMessage(
            content=full_text,
            tool_calls=tool_calls,
            id=getattr(full_chunk, "id", None),
        )
        yield {
            "type": "result",
            "data": {
                "response": response,
                "tool_calls": tool_calls,
                "content": full_text,
            },
        }
    except Exception as e:
        recovered_call = None
        failed_gen = _extract_failed_generation(e)
        if failed_gen:
            recovered_call = recover_failed_tool_call(failed_gen)

        if recovered_call:
            recovered_call["id"] = "recovered_tool_call"
            recovered_call["type"] = "tool_call"
            tool_calls = [recovered_call]
            yield {"type": "tool_start", "index": 0, "name": recovered_call["name"]}
            yield {
                "type": "tool_delta",
                "index": 0,
                "name": recovered_call["name"],
                "fields": recovered_call.get("args", {}),
            }
            response = AIMessage(content=full_text, tool_calls=tool_calls)
            yield {
                "type": "result",
                "data": {
                    "response": response,
                    "tool_calls": tool_calls,
                    "content": full_text,
                },
            }
        else:
            plain_llm = get_llm()
            is_start = _is_start_turn(messages)
            tool_name = "give_revision_notes" if is_start else "ask_question"
            yield {"type": "tool_start", "index": 0, "name": tool_name}

            text_out = ""
            async for chunk in plain_llm.astream(full_messages):
                delta = _extract_chunk_text(getattr(chunk, "content", ""))
                if delta:
                    text_out += delta
                    fields = (
                        {"topic_title": f"{topic} Revision Notes", "notes": text_out}
                        if is_start
                        else {"question": text_out}
                    )
                    yield {
                        "type": "tool_delta",
                        "index": 0,
                        "name": tool_name,
                        "fields": fields,
                    }

            text_out = text_out.strip()
            if is_start:
                tool_calls = [{
                    "name": "give_revision_notes",
                    "args": {
                        "topic_title": f"{topic} Revision Notes",
                        "notes": text_out,
                        "key_points": ""
                    },
                    "id": "plain_fallback_notes",
                    "type": "tool_call",
                }]
            else:
                tool_calls = [{
                    "name": "ask_question",
                    "args": {"question": text_out},
                    "id": "plain_fallback_question",
                    "type": "tool_call",
                }]
            response = AIMessage(content="", tool_calls=tool_calls)
            yield {
                "type": "result",
                "data": {
                    "response": response,
                    "tool_calls": tool_calls,
                    "content": "",
                },
            }
