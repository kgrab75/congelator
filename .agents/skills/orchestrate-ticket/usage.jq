def metrics: ["input_tokens", "cached_input_tokens", "output_tokens"];

def valid_usage:
  . as $usage
  | type == "object"
    and all(metrics[]; . as $key | $usage[$key] | type == "number" and . >= 0 and floor == .)
    and .cached_input_tokens <= .input_tokens;

def delta($before; $after):
  reduce metrics[] as $key ({}; .[$key] = $after[$key] - $before[$key]);

def note($sample; $reason):
  .notes += [{session: $sample.session, id: $sample.id, reason: $reason}];

def estimate:
  . as $row
  | ({"gpt-6.1-terra": [25, 1.25, 125], "gpt-6.2-sol": [50, 2.5, 250]})[.model // ""] as $rates
  | if .tier == "standard" and $rates != null then
      (($row.input_tokens - $row.cached_input_tokens) * $rates[0]
        + $row.cached_input_tokens * $rates[1] + $row.output_tokens * $rates[2]) / 1000000
    else null end;

reduce .[] as $sample ({sessions: {}, seen: {}, rows: [], notes: []};
  if ($sample.session | type != "string" or length == 0)
    or ($sample.id | type != "string" or length == 0)
    or ($sample.role != "controller" and $sample.role != "reviewer") then
    error("Invalid usage journal identity")
  else
    $sample.session as $session | $sample.id as $id
    | if .seen[$session][$id] == $sample then .
      elif .seen[$session][$id] != null then error("Conflicting usage journal record")
      else
        .seen[$session][$id] = $sample
        | if $sample.kind == "baseline" and (.sessions[$session] == null
            or (.sessions[$session].role == "controller" and $sample.role == "controller")) then
            .sessions[$session] //= {role: $sample.role, previous: null, measuring: false, labels: []}
            | .sessions[$session].labels = []
            | .sessions[$session].measuring = false
            | if ($sample.usage | valid_usage | not) then note($sample; "missing_baseline")
              elif (delta(.sessions[$session].previous // $sample.usage; $sample.usage) | valid_usage | not) then
                note($sample; "inconsistent_baseline")
              else
                .sessions[$session].previous = $sample.usage
                | .sessions[$session].measuring = true
              end
          elif $sample.kind == "attempt" and .sessions[$session].role == $sample.role
            and ($sample.status == "completed" or $sample.status == "interrupted") then
            .sessions[$session].labels += [{model: $sample.model, tier: $sample.tier}]
            | if $sample.status == "interrupted" then note($sample; "interrupted") else . end
            | if ($sample.usage | valid_usage | not) then note($sample; "missing_snapshot")
              else
                delta(.sessions[$session].previous // $sample.usage; $sample.usage) as $delta
                | if ($delta | valid_usage | not) then note($sample; "inconsistent_counters")
                  else
                    (if .sessions[$session].measuring then
                      (.sessions[$session].labels | map(.model) | unique) as $models
                      | (.sessions[$session].labels | map(.tier) | unique) as $tiers
                      | .rows += [$delta + {
                          role: $sample.role,
                          model: (if ($models | length) == 1 then $models[0] else null end),
                          tier: (if ($tiers | length) == 1 then $tiers[0] else null end)
                        }]
                    else . end)
                    | .sessions[$session].previous = $sample.usage
                    | .sessions[$session].measuring = true
                    | .sessions[$session].labels = []
                  end
              end
          else error("Expected a baseline before attempts, with repeat baselines for the controller only") end
      end
  end)
| (.rows | group_by([.role, .model, .tier]) | map(
    . as $group
    | reduce metrics[] as $key ($group[0]; .[$key] = ($group | map(.[$key]) | add))
    | . + {estimated_credits: estimate}
  )) as $breakdown
| (["controller", "reviewer"] - ($breakdown | map(.role) | unique)) as $unmeasured
| {
    ticket: $ticket,
    partial: (($unmeasured | length) > 0 or (.notes | length) > 0 or any($breakdown[]; .estimated_credits == null)),
    estimated_credits_for_attributed_usage: ($breakdown | map(.estimated_credits | numbers) | add),
    breakdown: $breakdown,
    unmeasured_roles: $unmeasured,
    notes: .notes
  }
