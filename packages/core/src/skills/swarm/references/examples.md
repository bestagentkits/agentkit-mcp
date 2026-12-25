# Examples

How four common requests go. Copy the steps, not the words.

## A fix as a pull request

"Fix the date bug in our shop and open a pull request." / "Sửa lỗi ngày tháng rồi mở pull request giúp mình."

1. This is new work: [look first, then preview](../SKILL.md#start) with `profile` `coding` and the [repository](planning.md#coding).
2. When `capabilities` has `repo.publish_draft`, say that a successful run opens a draft and who can see it. It is never merged.
3. When it is `finished`, call `swarm_result` and give the link of the draft. Without a draft, say why and offer the patch.

## Only a patch

"Change it, but do not open anything on GitHub." / "Sửa thôi, đừng đưa gì lên GitHub."

A coding run cannot be told to skip the draft when `capabilities` has `repo.publish_draft`: say so before you start, and ask. Without that entry there is only the patch file. Hand it over from `swarm_result` as [files](files.md#fetch-files) say.

## Files in and out

"Compare the prices in this sheet." / "So sánh giá trong bảng này."

1. Ask for the sheet as CSV, then [attach it](files.md#attach-files) and name it in `files`.
2. When the run is `finished`, offer only files that `swarm_result` lists as `ready`, and name the time they stay.

## The morning after

"What happened overnight?" / "Đêm qua chạy tới đâu rồi?"

This is a question, so it [never starts work](../SKILL.md#first-a-question-or-new-work). Call `swarm_status` without `runId`, then `swarm_result` for each finished run, and use the [morning handover](messages.md#morning-handover--bàn-giao-buổi-sáng). A run that stopped or failed is reported as it is. Run it again only when the person asks.

## Something Swarm cannot do

"Merge it and email the customer." / "Merge rồi gửi mail cho khách."

Say which part Swarm cannot do, offer the part it can, and name what gets the rest done: the person merges on GitHub, or another tool of this app sends the message when they ask for it. Never do the work another way without saying so, and never report a part as done that was not.
