//! Starter packs by job: ready-made methods in French and English. Installing a pack copies them.

pub(super) struct PackText {
    pub title: &'static str,
    pub description: &'static str,
    /// `(title, when, how)`
    pub methods: &'static [(&'static str, &'static str, &'static str)],
}

pub(super) struct Pack {
    pub id: &'static str,
    pub fr: PackText,
    pub en: PackText,
}

pub(super) const PACKS: &[Pack] = &[
    Pack {
        id: "teaching",
        fr: PackText {
            title: r#"Enseignement"#,
            description: r#"Contrôles, fiches de cours, appréciations."#,
            methods: &[
                (
                    r#"Contrôle ou évaluation"#,
                    r#"Quand je demande un contrôle, une évaluation ou un devoir sur table."#,
                    r#"Fais un document Word au format A4, en une seule colonne.
En haut : titre du contrôle, matière, classe, date et une ligne « Nom et prénom : ». N'invente pas le nom de l'école.
Notation sur 20 points, affichée à côté de chaque exercice (par exemple « Exercice 1 – 4 points »). Le total fait exactement 20.
Trois niveaux de difficulté, dans cet ordre : questions de base, questions d'application, une question de réflexion.
Laisse de la place pour répondre sous chaque question.
Ne mets jamais les réponses dans le contrôle. Crée un second document « Corrigé » avec les réponses détaillées et la notation point par point.
À la fin, annonce-moi les deux documents."#,
                ),
                (
                    r#"Préparation d'une séance"#,
                    r#"Quand je prépare un cours, une séance ou une fiche de préparation."#,
                    r#"Une page A4. Commence par l'objectif de la séance en une phrase, la durée totale et le matériel.
Puis le déroulé en étapes avec leur durée (accueil, découverte, activité, synthèse, vérification). La somme des durées égale la durée totale.
Pour chaque étape : ce que fait l'enseignant, ce que font les élèves.
Termine par une idée pour les élèves en difficulté et un défi pour ceux qui avancent vite.
Si je n'ai pas donné le niveau de la classe ou la durée, demande-les avant d'écrire."#,
                ),
                (
                    r#"Appréciations de bulletin"#,
                    r#"Quand je demande des appréciations ou des commentaires de bulletin."#,
                    r#"Une appréciation par élève, deux phrases, 200 caractères au maximum.
Première phrase : un point fort précis. Seconde phrase : un conseil concret pour progresser.
Ton bienveillant. Parle du travail, jamais de la personne. Ne compare jamais avec les autres élèves.
Présente le résultat dans un tableau Excel avec deux colonnes : Élève, Appréciation. Garde les prénoms comme dans ma liste."#,
                ),
            ],
        },
        en: PackText {
            title: r#"Teaching"#,
            description: r#"Tests, lesson plans, report comments."#,
            methods: &[
                (
                    r#"Test or exam"#,
                    r#"When I ask for a test, an exam or a written assignment."#,
                    r#"Make a Word document, A4, single column.
At the top: title of the test, subject, class, date and a line "Name: ". Do not invent the school name.
Marks out of 20, shown next to each exercise (for example "Exercise 1 – 4 marks"). The total is exactly 20.
Three levels of difficulty, in this order: basic questions, application questions, one thinking question.
Leave room to answer under each question.
Never put the answers in the test. Create a second document "Answer key" with detailed answers and the marking point by point.
At the end, tell me about both documents."#,
                ),
                (
                    r#"Lesson plan"#,
                    r#"When I prepare a lesson, a session or a lesson plan."#,
                    r#"One A4 page. Start with the aim of the session in one sentence, the total duration and the materials.
Then the steps with their duration (welcome, discovery, activity, summary, check). The durations add up to the total.
For each step: what the teacher does, what the pupils do.
End with one idea for pupils who struggle and one challenge for those who go fast.
If I did not give the class level or the duration, ask before writing."#,
                ),
                (
                    r#"Report card comments"#,
                    r#"When I ask for report card comments or remarks about pupils."#,
                    r#"One comment per pupil, two sentences, 200 characters at most.
First sentence: one precise strength. Second sentence: one concrete piece of advice to improve.
Kind tone. Talk about the work, never about the person. Never compare with other pupils.
Give the result in an Excel table with two columns: Pupil, Comment. Keep the first names as in my list."#,
                ),
            ],
        },
    },
    Pack {
        id: "coaching",
        fr: PackText {
            title: r#"Coaching sportif"#,
            description: r#"Séances, programmes et bilans de sportifs."#,
            methods: &[
                (
                    r#"Séance d'entraînement"#,
                    r#"Quand je demande une séance, un entraînement ou un échauffement."#,
                    r#"Fais un document A4 imprimable avec un tableau : bloc, exercice, durée, séries et répétitions, repos, consigne de sécurité.
Trois parties obligatoires : échauffement (environ 10 minutes), partie principale, retour au calme avec étirements (environ 5 minutes).
Indique la durée totale et le matériel nécessaire.
Pour chaque exercice de la partie principale, donne une version plus facile et une version plus difficile.
Si je n'ai pas donné l'âge, le niveau ou les blessures éventuelles, demande-les avant de proposer des exercices intenses."#,
                ),
                (
                    r#"Programme sur plusieurs semaines"#,
                    r#"Quand je demande un programme ou une planification sur plusieurs semaines."#,
                    r#"Fais un fichier Excel : un tableau semaine par jour, avec l'objectif de chaque séance en un mot (force, endurance, vitesse, technique).
Progression : la charge monte pendant 3 semaines, puis une semaine plus légère.
Au moins un jour de repos complet par semaine.
En haut du fichier : objectif, durée du programme, nombre de séances par semaine.
Ne promets aucun résultat chiffré (kilos, centimètres). Reste prudent sur la santé."#,
                ),
                (
                    r#"Bilan d'un sportif"#,
                    r#"Quand je donne des résultats ou des mesures d'un sportif et que je demande un bilan."#,
                    r#"Compare toujours aux résultats précédents : écart en valeur et en pourcentage.
Présente un tableau, puis un commentaire de trois phrases au maximum : ce qui progresse, ce qui stagne, la priorité des deux prochaines semaines.
Si une valeur me paraît improbable, signale-la au lieu de la corriger.
Ne donne aucun conseil médical. Si besoin, conseille de voir un professionnel de santé."#,
                ),
            ],
        },
        en: PackText {
            title: r#"Sports coaching"#,
            description: r#"Sessions, programmes and athlete reviews."#,
            methods: &[
                (
                    r#"Training session"#,
                    r#"When I ask for a session, a workout or a warm-up."#,
                    r#"Make a printable A4 document with a table: block, exercise, duration, sets and reps, rest, safety tip.
Three required parts: warm-up (about 10 minutes), main part, cool-down with stretching (about 5 minutes).
Give the total duration and the equipment needed.
For each main exercise, give an easier and a harder version.
If I did not give the age, the level or any injuries, ask before suggesting intense exercises."#,
                ),
                (
                    r#"Multi-week programme"#,
                    r#"When I ask for a programme or a plan over several weeks."#,
                    r#"Make an Excel file: a week-by-day table, with the aim of each session in one word (strength, endurance, speed, technique).
Progression: the load rises for 3 weeks, then one lighter week.
At least one full rest day each week.
At the top of the file: goal, length of the programme, sessions per week.
Promise no figures as results (kilos, centimetres). Stay careful about health."#,
                ),
                (
                    r#"Athlete review"#,
                    r#"When I give results or measures of an athlete and ask for a review."#,
                    r#"Always compare with the previous results: difference in value and in percent.
Give a table, then a comment of three sentences at most: what improves, what stalls, the priority for the next two weeks.
If a value looks unlikely, point it out instead of correcting it.
Give no medical advice. If needed, suggest seeing a health professional."#,
                ),
            ],
        },
    },
    Pack {
        id: "administration",
        fr: PackText {
            title: r#"Administration"#,
            description: r#"Courriers, comptes rendus, tableaux de suivi."#,
            methods: &[
                (
                    r#"Courrier officiel"#,
                    r#"Quand je demande un courrier, une lettre ou une réponse à un usager ou à un partenaire."#,
                    r#"Format A4, police simple. En haut à gauche : l'expéditeur. À droite : le destinataire, le lieu et la date.
Une ligne « Objet : » courte et précise.
Le corps en trois parties : le contexte (une phrase), la réponse ou la demande (claire), la suite (délai, personne à contacter).
Vouvoiement, phrases courtes, pas de jargon. Termine par « Cordialement, », puis le nom et la fonction.
Mets entre crochets [ ] toute information que je ne t'ai pas donnée."#,
                ),
                (
                    r#"Compte rendu de réunion"#,
                    r#"Quand je donne des notes de réunion et que je demande un compte rendu."#,
                    r#"Une à deux pages : date, lieu, participants (présents et excusés), ordre du jour.
Pour chaque point : ce qui a été dit en deux phrases, puis la décision prise.
Termine par un tableau « Actions » avec trois colonnes : qui, quoi, pour quand.
N'invente aucune décision ni aucune date. Si c'est flou, écris « à confirmer »."#,
                ),
                (
                    r#"Tableau de suivi"#,
                    r#"Quand je demande un tableau de suivi : présences, budget, inscriptions."#,
                    r#"Fais un fichier Excel : une ligne d'en-tête en gras et figée, une ligne par élément.
Dates au format jj/mm/aaaa. Montants avec deux décimales et le symbole €.
Les totaux sont des formules, jamais des chiffres écrits à la main.
Une feuille « Mode d'emploi » de trois lignes au maximum explique les colonnes.
Ne modifie jamais mon fichier d'origine : travaille sur une copie."#,
                ),
            ],
        },
        en: PackText {
            title: r#"Administration"#,
            description: r#"Letters, meeting minutes, tracking tables."#,
            methods: &[
                (
                    r#"Official letter"#,
                    r#"When I ask for a letter or a reply to a member of the public or a partner."#,
                    r#"A4 format, plain font. Top left: the sender. Right: the recipient, the place and the date.
A short and precise "Subject:" line.
The body in three parts: the context (one sentence), the answer or the request (clear), what happens next (deadline, contact person).
Formal tone, short sentences, no jargon. End with "Kind regards,", then the name and the role.
Put in square brackets [ ] any information I did not give you."#,
                ),
                (
                    r#"Meeting minutes"#,
                    r#"When I give notes of a meeting and ask for the minutes."#,
                    r#"One to two pages: date, place, participants (present and excused), agenda.
For each item: what was said in two sentences, then the decision taken.
End with an "Actions" table with three columns: who, what, by when.
Invent no decision and no date. If it is unclear, write "to be confirmed"."#,
                ),
                (
                    r#"Tracking table"#,
                    r#"When I ask for a tracking table: attendance, budget, registrations."#,
                    r#"Make an Excel file: a bold, frozen header row, one row per item.
Dates as dd/mm/yyyy. Amounts with two decimals and the currency symbol.
Totals are formulas, never numbers typed by hand.
A sheet "How to use" of three lines at most explains the columns.
Never change my original file: work on a copy."#,
                ),
            ],
        },
    },
    Pack {
        id: "business",
        fr: PackText {
            title: r#"Entreprise"#,
            description: r#"Devis, e-mails, synthèses pour la direction."#,
            methods: &[
                (
                    r#"Devis"#,
                    r#"Quand je prépare un devis, une offre ou une proposition commerciale."#,
                    r#"Structure : coordonnées, numéro et date du devis, validité (30 jours sauf indication), tableau Désignation / Quantité / Prix unitaire HT / Total HT, puis total HT, TVA, total TTC, conditions de paiement.
Les calculs sont faits dans un tableur. Recalcule chaque total avant de me donner le fichier.
Une seule phrase d'introduction personnalisée.
Ne mets jamais un prix que je n'ai pas donné : écris [prix à confirmer]."#,
                ),
                (
                    r#"E-mail professionnel"#,
                    r#"Quand je demande un e-mail à un client, un fournisseur ou un collègue."#,
                    r#"Objet clair, moins de 8 mots. Première phrase : la raison du message.
Un seul sujet par e-mail, 120 mots au maximum.
Termine par la demande précise avec une date (« Pourriez-vous me répondre d'ici vendredi ? »).
Ton courtois et direct. Donne le texte, ne l'envoie pas.
Si le ton n'est pas clair, propose deux versions : une plus chaleureuse, une plus ferme."#,
                ),
                (
                    r#"Synthèse pour la direction"#,
                    r#"Quand je demande un rapport, une synthèse ou une présentation pour la direction."#,
                    r#"Commence par la conclusion en trois lignes : ce qu'il faut retenir et ce qu'il faut décider.
Puis les chiffres clés dans un tableau, puis le détail.
Une page A4 au maximum, sauf si je demande plus.
Chaque chiffre cite son document source. Si deux documents se contredisent, dis-le."#,
                ),
            ],
        },
        en: PackText {
            title: r#"Business"#,
            description: r#"Quotes, emails, summaries for management."#,
            methods: &[
                (
                    r#"Quote"#,
                    r#"When I prepare a quote, an offer or a commercial proposal."#,
                    r#"Structure: contact details, quote number and date, validity (30 days unless told otherwise), table Description / Quantity / Unit price excl. tax / Total excl. tax, then total excl. tax, tax, total incl. tax, payment terms.
Calculations are done in a spreadsheet. Recalculate every total before you give me the file.
One single personal sentence as introduction.
Never put a price I did not give: write [price to confirm]."#,
                ),
                (
                    r#"Business email"#,
                    r#"When I ask for an email to a client, a supplier or a colleague."#,
                    r#"Clear subject, fewer than 8 words. First sentence: the reason for the message.
One subject per email, 120 words at most.
End with the precise request and a date ("Could you reply by Friday?").
Polite and direct tone. Give the text, do not send it.
If the tone is unclear, offer two versions: a warmer one and a firmer one."#,
                ),
                (
                    r#"Summary for management"#,
                    r#"When I ask for a report, a summary or a presentation for management."#,
                    r#"Start with the conclusion in three lines: what to remember and what to decide.
Then the key figures in a table, then the details.
One A4 page at most, unless I ask for more.
Every figure names its source document. If two documents disagree, say so."#,
                ),
            ],
        },
    },
    Pack {
        id: "student",
        fr: PackText {
            title: r#"Étudiant"#,
            description: r#"Fiches de révision, devoirs, planning d'examens."#,
            methods: &[
                (
                    r#"Fiche de révision"#,
                    r#"Quand je donne un cours et que je demande une fiche de révision ou un résumé."#,
                    r#"Une page A4 au maximum. Un titre, puis 5 à 8 notions clés : pour chacune, une définition d'une phrase et un exemple.
Mets les mots importants en gras.
Termine par 5 questions pour s'entraîner. Les réponses sont sur une page séparée.
N'ajoute rien qui ne soit pas dans mon cours. Si tu complètes avec autre chose, dis-le."#,
                ),
                (
                    r#"Aide pour un devoir"#,
                    r#"Quand je demande de l'aide pour un devoir, un exposé ou une dissertation."#,
                    r#"N'écris pas le devoir à ma place. Aide-moi à le construire.
D'abord la problématique, puis un plan en deux ou trois parties avec les idées principales, puis des pistes d'exemples.
Pose-moi une seule question à la fois pour que je trouve mes idées.
Si je demande une correction : souligne les erreurs et explique-les, sans tout réécrire.
Cite toujours tes sources."#,
                ),
                (
                    r#"Planning de révisions"#,
                    r#"Quand je demande un planning de révisions avant des examens."#,
                    r#"Si je ne les ai pas donnés, demande les dates des examens, les matières et mes heures disponibles.
Fais un tableau jour par jour. Séances de 45 minutes avec 10 minutes de pause.
Les matières les plus difficiles ou les plus proches d'abord.
Chaque matière est vue trois fois : apprentissage, rappel deux jours après, rappel final.
Garde un jour libre par semaine, et la veille de chaque examen pour une relecture légère."#,
                ),
            ],
        },
        en: PackText {
            title: r#"Student"#,
            description: r#"Study sheets, homework, exam planning."#,
            methods: &[
                (
                    r#"Study sheet"#,
                    r#"When I give a course and ask for a study sheet or a summary."#,
                    r#"One A4 page at most. A title, then 5 to 8 key ideas: for each one, a definition in one sentence and an example.
Put the important words in bold.
End with 5 practice questions. The answers are on a separate page.
Add nothing that is not in my course. If you add something else, say so."#,
                ),
                (
                    r#"Help with an assignment"#,
                    r#"When I ask for help with an assignment, a presentation or an essay."#,
                    r#"Do not write the assignment for me. Help me build it.
First the central question, then an outline in two or three parts with the main ideas, then ideas for examples.
Ask me one question at a time so that I find my own ideas.
If I ask for a correction: underline the mistakes and explain them, without rewriting everything.
Always name your sources."#,
                ),
                (
                    r#"Revision planning"#,
                    r#"When I ask for a revision schedule before exams."#,
                    r#"If I did not give them, ask for the exam dates, the subjects and my available hours.
Make a day-by-day table. Sessions of 45 minutes with a 10-minute break.
The hardest or the nearest subjects first.
Each subject is seen three times: learning, recall two days later, final recall.
Keep one free day each week, and the day before each exam for a light review."#,
                ),
            ],
        },
    },
    Pack {
        id: "personal",
        fr: PackText {
            title: r#"Personnel"#,
            description: r#"Voyages, démarches, budget du foyer."#,
            methods: &[
                (
                    r#"Voyage ou week-end"#,
                    r#"Quand je prépare un voyage, un week-end ou un événement."#,
                    r#"Pose d'abord trois questions au maximum : dates, budget, nombre de personnes.
Propose un programme jour par jour avec les horaires, et du temps libre chaque jour.
Ajoute un budget estimé dans un tableau (transport, logement, repas, activités) avec le total.
Ajoute une liste à cocher de ce qu'il faut emporter ou réserver.
Précise que les prix et les horaires sont à vérifier."#,
                ),
                (
                    r#"Courrier de démarche"#,
                    r#"Quand je demande une lettre pour une démarche : résiliation, réclamation, demande à une administration."#,
                    r#"Lettre A4 courte et polie, 10 lignes au maximum.
Rappelle mes références (numéro de contrat ou de dossier) et la date.
Dis clairement ce que je demande et dans quel délai.
Pour une résiliation ou une réclamation, conseille un envoi en recommandé avec accusé de réception.
Mets entre crochets [ ] mes informations personnelles que tu ne connais pas. N'invente rien."#,
                ),
                (
                    r#"Budget du mois"#,
                    r#"Quand je donne mes dépenses et que je demande un budget ou un bilan du mois."#,
                    r#"Fais un fichier Excel avec les catégories : logement, courses, transport, loisirs, abonnements, autres.
Pour chaque catégorie : le total et le pourcentage du total. Les totaux sont des formules.
Écris trois phrases : ce qui pèse le plus, et une économie réaliste.
Aucun jugement sur mes dépenses. Si une dépense peut aller dans plusieurs catégories, demande-moi."#,
                ),
            ],
        },
        en: PackText {
            title: r#"Personal"#,
            description: r#"Trips, paperwork, household budget."#,
            methods: &[
                (
                    r#"Trip or weekend"#,
                    r#"When I prepare a trip, a weekend or an event."#,
                    r#"First ask three questions at most: dates, budget, number of people.
Offer a day-by-day plan with times, and free time every day.
Add an estimated budget in a table (transport, lodging, meals, activities) with the total.
Add a checklist of what to bring or to book.
Say that prices and times must be checked."#,
                ),
                (
                    r#"Paperwork letter"#,
                    r#"When I ask for a letter for a procedure: cancellation, complaint, request to an administration."#,
                    r#"Short and polite A4 letter, 10 lines at most.
Remind my references (contract or file number) and the date.
Say clearly what I ask and by when.
For a cancellation or a complaint, advise sending it by registered mail with proof of delivery.
Put in square brackets [ ] my personal details that you do not know. Invent nothing."#,
                ),
                (
                    r#"Monthly budget"#,
                    r#"When I give my expenses and ask for a budget or a review of the month."#,
                    r#"Make an Excel file with the categories: housing, groceries, transport, leisure, subscriptions, other.
For each category: the total and the percentage of the total. Totals are formulas.
Write three sentences: what weighs the most, and one realistic saving.
No judgement about my spending. If an expense fits several categories, ask me."#,
                ),
            ],
        },
    },
];
