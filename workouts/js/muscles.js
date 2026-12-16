// Canonical regions used by both the volume map and exercise substitution.
const regions = [
    ['Chest', /chest|pecs?/i], ['Shoulders', /delt|shoulder/i],
    ['Back', /lats|rhomboid|traps|back|teres major|levator/i], ['Biceps', /bicep|brachialis/i],
    ['Triceps', /tricep/i], ['Forearms', /wrist|forearm/i], ['Core', /abs|core|serratus/i],
    ['Glutes', /glute/i], ['Quads', /quad/i], ['Hamstrings', /hamstring/i],
    ['Calves', /calves|soleus/i], ['Shins', /lower leg|tibialis/i]
];

// Some older catalog entries have a name but no muscle tags. Prefer the
// catalog when present and leave ambiguous moves unclassified.
const byName = [
    [/wrist curl|wrist extension|dead hang/, ['Forearms']],
    [/calf/, ['Calves']],
    [/leg curl/, ['Hamstrings']],
    [/good morning|deadlift|kettlebell swing|glute.ham/, ['Hamstrings', 'Glutes']],
    [/squat|leg press|lunge|step.up/, ['Quads', 'Glutes']],
    [/leg extension/, ['Quads']],
    [/glute|hip (?:thrust|bridge|extension|abductor)|frog pump/, ['Glutes']],
    [/tricep|skull ?crusher|pushdown|tate press|close.grip bench/, ['Triceps']],
    [/curl|bicep/, ['Biceps']],
    [/shoulder|delt|overhead press|upright row|lateral raise|front (?:plate )?raise|reverse fly|landmine press/, ['Shoulders']],
    [/\brows?\b|pull[ -]?(?:down|up)|chin[ -]?up|back (?:fly|extension)|hyperextension|pullovers?|rack pull/, ['Back']],
    [/(?:bench|chest|squeeze|floor) press|chest dip|push[ -]?up|\bfly\b|crossover/, ['Chest']],
    [/crunch|plank|(?:leg|knee) raise|sit[ -]?up|toe touch|toes to bar|dead bug|mountain climber|flutter kick/, ['Core']]
];

export function muscleGroups(exercise) {
    const tags = [exercise?.muscles, exercise?.category].join(' ');
    const found = regions.filter(([, pattern]) => pattern.test(tags)).map(([name]) => name);
    if (found.length) return found;
    return [...(byName.find(([pattern]) => pattern.test(String(exercise?.name || '').toLowerCase()))?.[1] || [])];
}

export const muscleNames = regions.map(([name]) => name);
