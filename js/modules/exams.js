import { db, getCachedDocs, setDocument, updateDocument, deleteDocument, commitTrackedBatch } from "../core/firebase-config.js";
import { 
  collection, doc, query, where, writeBatch 
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import { getActiveAcademicYear } from "../core/db.js";
import { UI } from "../core/ui.js";
import { calculateGrade, padAdmissionNo } from "../core/utils.js";

async function commitInBatches(operations, collectionName) {
  for (let offset = 0; offset < operations.length; offset += 450) {
    const batch = writeBatch(db);
    operations.slice(offset, offset + 450).forEach(operation => operation(batch));
    await commitTrackedBatch(batch, [collectionName]);
  }
}

async function clearPublishedResults(examId, keepIds = []) {
  const snapshot = await getCachedDocs(query(
    collection(db, "public_results"),
    where("examId", "==", examId)
  ), "public_results", `exam:${examId}`);
  const keep = new Set(keepIds);
  const stale = snapshot.docs.filter(result => !keep.has(result.id));
  await commitInBatches(
    stale.map(result => batch => batch.delete(doc(db, "public_results", result.id))),
    "public_results"
  );
}

function getYearFromDate(dateInput) {
  if (!dateInput) return null;
  if (dateInput instanceof Date) {
    return isNaN(dateInput.getTime()) ? null : dateInput.getFullYear();
  }
  const [year] = String(dateInput).split(/[-/]/);
  const parsedYear = parseInt(year, 10);
  return isNaN(parsedYear) ? null : parsedYear;
}

function computeClassroomRanks(resultRecords) {
  const classroomGroups = new Map();

  resultRecords.forEach(res => {
    const crmId = res.classroomId || "unassigned";
    if (!classroomGroups.has(crmId)) {
      classroomGroups.set(crmId, []);
    }

    let grandTotal = 0;
    let grandMax = 0;
    let allPassed = true;
    let isAbsent = true;

    Object.entries(res)
      .filter(([k, v]) => k.startsWith("marks_") && v && typeof v === "object")
      .forEach(([_, sub]) => {
        const isAb = sub.isAbsent || sub.total === "AB";
        if (!isAb) isAbsent = false;
        const val = isAb ? 0 : (parseFloat(sub.total) || 0);
        grandTotal += val;
        grandMax += Number(sub.maxTotal) || 100;
        if (!sub.isPassed) allPassed = false;
      });

    classroomGroups.get(crmId).push({
      result: res,
      grandTotal,
      grandMax,
      allPassed: !isAbsent && allPassed,
      isAbsent
    });
  });

  const rankLookup = new Map();

  classroomGroups.forEach((studentsInCrm) => {
    studentsInCrm.sort((a, b) => {
      if (a.allPassed && !b.allPassed) return -1;
      if (!a.allPassed && b.allPassed) return 1;
      if (!a.isAbsent && b.isAbsent) return -1;
      if (a.isAbsent && !b.isAbsent) return 1;
      return b.grandTotal - a.grandTotal;
    });

    const totalStudentsInClass = studentsInCrm.length;
    let currentRank = 1;

    studentsInCrm.forEach((item, idx) => {
      let assignedRank = "-";
      if (item.allPassed) {
        if (idx > 0 && item.grandTotal === studentsInCrm[idx - 1].grandTotal) {
          assignedRank = rankLookup.get(studentsInCrm[idx - 1].result.studentId)?.rank || currentRank;
        } else {
          assignedRank = currentRank;
        }
        currentRank++;
      }

      rankLookup.set(item.result.studentId, {
        rank: assignedRank,
        maxRank: totalStudentsInClass
      });
    });
  });

  return rankLookup;
}

function formatPublicationDoc(result, student, exam, publishedAt, rankInfo = { rank: "-", maxRank: 0 }) {
  const marks = Object.fromEntries(
    Object.entries(result)
      .filter(([key, value]) => key.startsWith("marks_") && value && typeof value === "object")
      .map(([key, value]) => {
        const subjectId = value.subjectId || key.slice("marks_".length);
        const schedule = (exam.schedules || []).find(item => item.subjectId === subjectId);
        const scheduledMax = (schedule?.modes || []).reduce((total, mode) => total + (Number(mode.max) || 0), 0);
        const maxTotal = Number(value.maxTotal) || scheduledMax || 100;
        const total = value.total === "AB" ? 0 : (Number(value.total) || 0);
        
        return [key, {
          ...value,
          subjectId,
          maxTotal,
          percentage: value.percentage !== undefined
            ? Number(value.percentage)
            : (value.isAbsent ? 0 : (total / maxTotal) * 100)
        }];
      })
  );

  return {
    id: `${exam.id}_${result.admissionNo}`,
    data: {
      examId: exam.id,
      examName: result.examName || exam.name,
      admissionNo: result.admissionNo,
      dob: student.dob,
      dobYear: getYearFromDate(student.dob),
      studentName: result.studentName || student.name,
      classroomId: result.classroomId || student.classroomId || "",
      classroomName: result.classroomName || student.classroomName || "",
      mode: student.mode || result.mode || "offline",
      examAttendance: result.examAttendance || null,
      [`att_${exam.id}`]: result[`att_${exam.id}`] || result.examAttendance || null,
      rank: rankInfo.rank,
      maxRank: rankInfo.maxRank,
      isPublished: true,
      publishedAt,
      lastUpdated: result.lastUpdated || publishedAt,
      ...marks
    }
  };
}

async function publishExamResults(exam) {
  const [resultsSnap, studentsSnap] = await Promise.all([
    getCachedDocs(query(collection(db, "results"), where("examId", "==", exam.id)), "results", `exam:${exam.id}`),
    getCachedDocs(collection(db, "students"), "students")
  ]);
  const studentsById = new Map(studentsSnap.docs.map(student => [student.id, student.data()]));
  const publishedAt = new Date().toISOString();
  const resultRecords = resultsSnap.docs
    .map(snapshot => snapshot.data())
    .filter(result => Object.keys(result).some(key => key.startsWith("marks_")));

  if (resultRecords.length === 0) {
    throw new Error("Enter marks for at least one student before publishing this exam.");
  }

  const rankLookup = computeClassroomRanks(resultRecords);

  const publications = resultRecords.map(result => {
    const student = studentsById.get(result.studentId);
    if (!student) throw new Error(`Student record not found for admission no. ${result.admissionNo || "unknown"}.`);
    if (!result.admissionNo || !student.dob) throw new Error(`Admission number or DOB missing for ${student.name || result.studentId}.`);
    const rankInfo = rankLookup.get(result.studentId) || { rank: "-", maxRank: 0 };
    return formatPublicationDoc(result, student, exam, publishedAt, rankInfo);
  });

  await updateDocument("exams", exam.id, { isPublished: false });
  await commitInBatches(publications.map(publication => batch =>
    batch.set(doc(db, "public_results", publication.id), publication.data)
  ), "public_results");
  await updateDocument("exams", exam.id, { isPublished: true, publishedAt });
  await clearPublishedResults(exam.id, publications.map(publication => publication.id));

  return publications.length;
}

async function updatePublishedResults(exam) {
  if (!exam.isPublished) {
    throw new Error("This exam is not published yet. Please publish it first.");
  }

  const lastPublishedAt = exam.publishedAt || "1970-01-01T00:00:00.000Z";

  const [resultsSnap, studentsSnap] = await Promise.all([
    getCachedDocs(query(collection(db, "results"), where("examId", "==", exam.id)), "results", `exam:${exam.id}`),
    getCachedDocs(collection(db, "students"), "students")
  ]);

  const studentsById = new Map(studentsSnap.docs.map(student => [student.id, student.data()]));
  const newPublishedAt = new Date().toISOString();
  const allResults = resultsSnap.docs
    .map(snapshot => snapshot.data())
    .filter(result => Object.keys(result).some(key => key.startsWith("marks_")));

  const rankLookup = computeClassroomRanks(allResults);

  const changedResults = allResults.filter(result => {
    return Boolean(result.lastUpdated && result.lastUpdated > lastPublishedAt);
  });

  if (changedResults.length === 0) {
    return 0;
  }

  const publications = changedResults.map(result => {
    const student = studentsById.get(result.studentId);
    if (!student) throw new Error(`Student record not found for admission no. ${result.admissionNo || "unknown"}.`);
    const rankInfo = rankLookup.get(result.studentId) || { rank: "-", maxRank: 0 };
    return formatPublicationDoc(result, student, exam, newPublishedAt, rankInfo);
  });

  await commitInBatches(publications.map(publication => batch =>
    batch.set(doc(db, "public_results", publication.id), publication.data, { merge: true })
  ), "public_results");

  await updateDocument("exams", exam.id, { publishedAt: newPublishedAt });

  return publications.length;
}

export const ExamsModule = {
  id: "exams",
  title: "Examinations Master",
  roles: ["admin"],

  async render(container) {
    const activeYear = await getActiveAcademicYear();
    const [eSnap, clSnap, dSnap, sSnap, nSnap, crmSnap, csSnap] = await Promise.all([
      getCachedDocs(collection(db, "exams"), "exams"),
      getCachedDocs(collection(db, "classes"), "classes"),
      getCachedDocs(collection(db, "divisions"), "divisions"),
      getCachedDocs(collection(db, "subjects"), "subjects"),
      getCachedDocs(collection(db, "assessment_natures"), "assessment_natures"),
      getCachedDocs(collection(db, "classrooms"), "classrooms"),
      getCachedDocs(collection(db, "classroom_subjects"), "classroom_subjects")
    ]);

    const exams = eSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const classes = clSnap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a,b) => (a.order || 0) - (b.order || 0));
    const divisions = dSnap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a,b) => (a.code || "").localeCompare(b.code || ""));
    const subjects = sSnap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a,b) => (a.code || "").localeCompare(b.code || ""));
    const classrooms = crmSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const classroomSubjects = csSnap.docs.map(d => ({ id: d.id, ...d.data() }));

    let natures = nSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    if (natures.length === 0) {
      const defaultNatures = ["TE", "CE", "Oral", "OMR", "Practical", "Viva", "Thilawa"];
      for (const name of defaultNatures) {
        const id = "nat_" + name.toLowerCase().replace(/[^a-z0-9]/g, "_");
        const obj = { id, name };
        await setDocument("assessment_natures", id, obj);
        natures.push(obj);
      }
    }

    container.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
        <div>
          <p style="color:var(--text-muted);font-size:13px; margin:2px 0 0 0;">
            Year: <strong>${activeYear ? activeYear.name : 'None Selected'}</strong> | Tap exam to open management workspace
          </p>
        </div>
        <button class="btn-primary" id="add-exam-btn" style="min-height:38px;">➕ Create Exam Session</button>
      </div>

      <div class="table-wrapper" style="margin-top:16px; overflow-x:auto; -webkit-overflow-scrolling:touch;">
        <table>
          <thead>
            <tr>
              <th>Exam Session Name</th>
              <th>Timetable Slots</th>
              <th>Status</th>
              <th>Last Published</th>
              <th style="text-align:center;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${exams.length === 0 ? `<tr><td colspan="5" style="text-align:center; padding:16px;">No exams created yet.</td></tr>` : ''}
            // Inside ExamsModule.render() in the table loop:
${exams.map(e => `
  <tr style="cursor:pointer;" class="exam-row" data-id="${e.id}">
    <td>
      <div style="display:flex; align-items:center; gap:8px;">
        <strong style="color:var(--primary); font-size:15px;">${e.name}</strong>
        ${e.isActive 
          ? `<span class="badge" style="background:#065f46; color:#a7f3d0; font-weight:700;">★ ACTIVE CURRENT SESSION</span>` 
          : `<span class="badge badge-inactive">ARCHIVED</span>`
        }
      </div>
      <div style="font-size:11px; color:var(--text-muted); margin-top:2px;">Tap to open Exam Workspace ➔</div>
    </td>
    <td><span class="badge badge-active">${(e.schedules || []).length} Slots</span></td>
    <td>
      <span class="badge ${e.isPublished ? 'badge-active' : 'badge-inactive'}">
        ${e.isPublished ? 'PUBLISHED' : 'DRAFT'}
      </span>
    </td>
    <td style="font-size:12px; color:var(--text-muted);">
      ${e.publishedAt ? new Date(e.publishedAt).toLocaleString("en-IN") : '-'}
    </td>
    <td style="text-align:center; white-space:nowrap;" onclick="event.stopPropagation();">
      <div style="display:flex; gap:6px; justify-content:center; flex-wrap:wrap;">
        ${!e.isActive ? `
          <button class="btn-secondary btn-sm set-active-btn" data-id="${e.id}" title="Set as current active exam session" style="min-height:32px; color:#d97706; font-weight:600;">
            ⭐ Set Active
          </button>
        ` : ''}

        <button class="btn-secondary btn-sm toggle-pub-btn" data-id="${e.id}" data-pub="${e.isPublished}" style="min-height:32px;">
          ${e.isPublished ? '🔒 Unpublish' : '⚡ Publish'}
        </button>

        ${e.isPublished ? `
          <button class="btn-primary btn-sm update-pub-btn" data-id="${e.id}" title="Publish modified marks/ranks" style="min-height:32px;">
            🔄 Update
          </button>
        ` : ''}

        <button class="btn-danger btn-sm del-exam-btn" data-id="${e.id}" title="Delete Exam" style="min-height:32px;">🗑️</button>
      </div>
    </td>
  </tr>
`).join("")}
          </tbody>
        </table>
      </div>
    `;

    // Row Click: Enter Workspace
    container.querySelectorAll(".exam-row").forEach(row => {
      row.onclick = () => {
        const exam = exams.find(e => e.id === row.dataset.id);
        renderExamWorkspace(exam, classes, divisions, subjects, natures, classrooms, classroomSubjects, container);
      };
    });

    container.querySelector("#add-exam-btn").onclick = () => {
      UI.showModal("Create Examination Session", `
        <label style="font-weight:600; font-size:13px;">Exam Session Name</label>
        <input type="text" id="ex-name" placeholder="Annual Examination 2026" required style="width:100%; margin-top:4px;" />
      `, async () => {
        const name = document.getElementById("ex-name").value.trim();
        if (!name) throw new Error("Exam name required");
        const id = "ex_" + name.toLowerCase().replace(/[^a-z0-9]/g, "_");
        await setDocument("exams", id, {
          id,
          name,
          academicYearId: activeYear ? activeYear.id : "",
          schedules: [],
          isPublished: false,
          createdAt: new Date().toISOString()
        });
        UI.toast("Exam session created!");
        ExamsModule.render(container);
      });
    };

    container.querySelectorAll(".toggle-pub-btn").forEach(b => {
      b.onclick = async () => {
        const pub = b.dataset.pub === "true";
        const exam = exams.find(item => item.id === b.dataset.id);
        b.disabled = true;
        try {
          if (pub) {
            await updateDocument("exams", b.dataset.id, { isPublished: false });
            await clearPublishedResults(b.dataset.id);
            UI.toast("Exam marked as draft. Results unpublished.");
          } else {
            const count = await publishExamResults(exam);
            UI.toast(`Published ranks and results for ${count} students.`);
          }
          ExamsModule.render(container);
        } catch (error) {
          UI.toast(error.message, "error");
          b.disabled = false;
        }
      };
    });

    container.querySelectorAll(".update-pub-btn").forEach(b => {
      b.onclick = async () => {
        const exam = exams.find(item => item.id === b.dataset.id);
        b.disabled = true;
        b.textContent = "Updating...";
        try {
          const count = await updatePublishedResults(exam);
          if (count === 0) {
            UI.toast("All published records are already up to date.");
          } else {
            UI.toast(`Updated public records & ranks for ${count} student(s).`);
          }
          ExamsModule.render(container);
        } catch (error) {
          UI.toast(`Update failed: ${error.message}`, "error");
          b.disabled = false;
          b.textContent = "🔄 Update";
        }
      };
    });

    container.querySelectorAll(".del-exam-btn").forEach(b => {
      b.onclick = async () => {
        if (confirm("Delete this examination session completely?")) {
          await deleteDocument("exams", b.dataset.id);
          ExamsModule.render(container);
        }
      };
    });

    container.querySelectorAll(".set-active-btn").forEach(btn => {
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      await setActiveExamSession(btn.dataset.id, exams);
      ExamsModule.render(container);
    } catch (err) {
      UI.toast(err.message, "error");
      btn.disabled = false;
    }
  };
});

  }
};

// ============================================================================
// EXAM WORKSPACE (Mobile-Friendly Sub-Tabs)
// ============================================================================
async function renderExamWorkspace(exam, classes, divisions, subjects, natures, classrooms, classroomSubjects, container) {
  let schedules = exam.schedules || [];

  container.innerHTML = `
    <div>
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:12px;">
        <div>
          <button class="btn-secondary btn-sm" id="exit-workspace-btn" style="min-height:34px; margin-bottom:6px;">⬅️ All Exam Sessions</button>
          <h2 style="margin:0; color:#064e3b; font-size:20px;">
            ${exam.name} <span style="font-size:13px; font-weight:normal; color:#64748b;">(Workspace)</span>
          </h2>
        </div>
        <span class="badge ${exam.isPublished ? 'badge-active' : 'badge-inactive'}">
          ${exam.isPublished ? 'PUBLISHED' : 'DRAFT MODE'}
        </span>
      </div>

      <!-- Scrollable Sub-Tabs for Mobile -->
      <div style="display:flex; gap:6px; border-bottom:2px solid #e2e8f0; margin-bottom:16px; overflow-x:auto; white-space:nowrap; -webkit-overflow-scrolling:touch; padding-bottom:2px;">
        <button class="ws-tab-btn active" data-tab="tab-timetable" style="padding:8px 14px; font-weight:700; border:none; background:transparent; border-bottom:2px solid #065f46; color:#065f46; cursor:pointer; flex-shrink:0;">
          🗓️ Timetable (<span id="ws-sched-count">${schedules.length}</span>)
        </button>
        <button class="ws-tab-btn" data-tab="tab-status" style="padding:8px 14px; font-weight:500; border:none; background:transparent; border-bottom:2px solid transparent; color:#64748b; cursor:pointer; flex-shrink:0;">
          📊 Status &amp; Progress
        </button>
        <button class="ws-tab-btn" data-tab="tab-marks-entry" style="padding:8px 14px; font-weight:500; border:none; background:transparent; border-bottom:2px solid transparent; color:#64748b; cursor:pointer; flex-shrink:0;">
          ✍️ Marks Entry Sheet
        </button>
      </div>

      <div id="ws-tab-content"></div>
    </div>
  `;

  container.querySelector("#exit-workspace-btn").onclick = () => ExamsModule.render(container);

  const tabBtns = container.querySelectorAll(".ws-tab-btn");
  const tabContent = container.querySelector("#ws-tab-content");

  const switchTab = (activeBtn, tabId) => {
    tabBtns.forEach(btn => {
      btn.style.borderBottom = "2px solid transparent";
      btn.style.color = "#64748b";
      btn.style.fontWeight = "500";
    });
    activeBtn.style.borderBottom = "2px solid #065f46";
    activeBtn.style.color = "#065f46";
    activeBtn.style.fontWeight = "700";

    if (tabId === "tab-timetable") renderTimetableSubTab();
    else if (tabId === "tab-status") renderStatusSubTab();
    else if (tabId === "tab-marks-entry") renderMarksEntrySubTab();
  };

  tabBtns.forEach(btn => {
    btn.onclick = () => switchTab(btn, btn.dataset.tab);
  });

  // --------------------------------------------------------------------------
  // SUB-TAB 1: TIMETABLE WORKBENCH
  // --------------------------------------------------------------------------
  function renderTimetableSubTab() {
    tabContent.innerHTML = `
      <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap:16px; align-items:start;">
        
        <!-- Right Form placed first on mobile if needed, or left list -->
        <div class="stat-card" style="padding:16px; order:2;">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
            <h3 style="margin:0; font-size:16px;">Scheduled Subjects</h3>
            <input type="text" id="tt-search" placeholder="Search class or subject..." style="font-size:12px; width:100%; max-width:200px;" />
          </div>

          <div class="table-wrapper" style="max-height:420px; overflow-x:auto; overflow-y:auto; -webkit-overflow-scrolling:touch;">
            <table>
              <thead>
                <tr>
                  <th>Classroom</th>
                  <th>Mode</th>
                  <th>Subject</th>
                  <th>Natures (Max/Pass)</th>
                  <th>Total Max</th>
                  <th style="text-align:center;">Action</th>
                </tr>
              </thead>
              <tbody id="tt-table-body"></tbody>
            </table>
          </div>
        </div>

        <!-- Easy Builder -->
        <div class="stat-card" style="padding:16px; background:#f8fafc; border:1px solid #cbd5e1; order:1;">
          <h3 style="margin:0 0 10px 0; color:#064e3b; font-size:16px;">➕ Add Timetable Entry</h3>
          
          <label style="font-size:12px; font-weight:600; display:block;">1. Delivery Mode</label>
          <select id="builder-mode" style="width:100%; margin-top:2px; margin-bottom:10px;">
            <option value="offline">Offline (Campus Classrooms)</option>
            <option value="online">Online (Virtual Classrooms)</option>
          </select>

          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
            <label style="font-size:12px; font-weight:600;">2. Select Classrooms</label>
            <label style="font-size:11px; color:var(--primary); cursor:pointer;">
              <input type="checkbox" id="crm-select-all" style="width:auto; vertical-align:middle;" /> Select All
            </label>
          </div>
          <div id="builder-crm-list" style="max-height:120px; overflow-y:auto; border:1px solid #cbd5e1; border-radius:6px; background:#fff; padding:6px; margin-bottom:12px;"></div>

          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
            <label style="font-size:12px; font-weight:600;">3. Select Subjects (Same Marks)</label>
            <label style="font-size:11px; color:var(--primary); cursor:pointer;">
              <input type="checkbox" id="sub-select-all" style="width:auto; vertical-align:middle;" /> Select All
            </label>
          </div>
          <div id="builder-sub-list" style="max-height:120px; overflow-y:auto; border:1px solid #cbd5e1; border-radius:6px; background:#fff; padding:6px; margin-bottom:12px;"></div>

          <div style="border:1px solid #e2e8f0; border-radius:6px; background:#fff; padding:10px; margin-bottom:14px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
              <label style="font-size:12px; font-weight:600;">4. Evaluation Breakdown</label>
              <button type="button" class="btn-secondary btn-sm" id="builder-add-nature-btn" style="min-height:28px;">➕ Add Nature</button>
            </div>
            <div id="builder-natures-box"></div>
          </div>

          <button class="btn-primary" id="builder-save-btn" style="width:100%; min-height:42px; font-weight:600;">
            💾 Save to Timetable (No Duplicates)
          </button>
        </div>

      </div>
    `;

    const ttBody = tabContent.querySelector("#tt-table-body");
    const modeSelect = tabContent.querySelector("#builder-mode");
    const crmListBox = tabContent.querySelector("#builder-crm-list");
    const subListBox = tabContent.querySelector("#builder-sub-list");
    const naturesBox = tabContent.querySelector("#builder-natures-box");

    const renderTable = (filterTerm = "") => {
      const term = filterTerm.toLowerCase().trim();
      const filtered = schedules.filter(s => 
        !term || 
        (s.classroomName && s.classroomName.toLowerCase().includes(term)) ||
        (s.subjectName && s.subjectName.toLowerCase().includes(term)) ||
        (s.className && s.className.toLowerCase().includes(term))
      );

      if (filtered.length === 0) {
        ttBody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding:16px;">No timetable entries scheduled.</td></tr>`;
        return;
      }

      ttBody.innerHTML = filtered.map(s => {
        const totalMax = (s.modes || []).reduce((acc, m) => acc + (m.max || 0), 0);
        const modesDesc = (s.modes || []).map(m => `${m.name}(${m.max}/${m.pass})`).join(" | ");
        const crmNameLabel = s.classroomName || `${s.className} - Div ${s.divCode || s.division || ''}`;
        return `
          <tr>
            <td><strong>${crmNameLabel}</strong></td>
            <td><span class="badge ${s.mode === 'online' ? 'badge-online' : 'badge-offline'}">${(s.mode || 'offline').toUpperCase()}</span></td>
            <td><strong>${s.subjectName}</strong></td>
            <td style="font-size:12px; color:#475569;">${modesDesc || '-'}</td>
            <td><strong>${totalMax}</strong></td>
            <td style="text-align:center;">
              <button class="btn-danger btn-sm del-slot-btn" data-key="${s.slotKey || `${s.classroomId}_${s.subjectId}`}" style="min-height:30px; min-width:30px;">✕</button>
            </td>
          </tr>
        `;
      }).join("");

      ttBody.querySelectorAll(".del-slot-btn").forEach(btn => {
        btn.onclick = async () => {
          const keyToDelete = btn.dataset.key;
          schedules = schedules.filter(s => (s.slotKey || `${s.classroomId}_${s.subjectId}`) !== keyToDelete);
          await updateDocument("exams", exam.id, { schedules });
          container.querySelector("#ws-sched-count").textContent = schedules.length;
          UI.toast("Timetable slot removed.");
          renderTable();
        };
      });
    };

    tabContent.querySelector("#tt-search").oninput = (e) => renderTable(e.target.value);
    renderTable();

    const refreshClassrooms = () => {
      const mode = modeSelect.value;
      const relevant = classrooms.filter(c => (c.mode || "offline") === mode);
      if (relevant.length === 0) {
        crmListBox.innerHTML = `<span style="font-size:12px; color:#94a3b8;">No ${mode.toUpperCase()} classrooms configured.</span>`;
        subListBox.innerHTML = `<span style="font-size:12px; color:#94a3b8;">Select classrooms first.</span>`;
        return;
      }

      crmListBox.innerHTML = relevant.map(c => `
        <label style="display:flex; align-items:center; gap:6px; font-size:12px; padding:3px 0; cursor:pointer;">
          <input type="checkbox" class="crm-cb" value="${c.id}" data-name="${c.name}" data-cid="${c.classId}" data-cname="${c.className}" data-div="${c.divCode || c.division || ''}" style="width:auto;" />
          <span>${c.name}</span>
        </label>
      `).join("");

      tabContent.querySelector("#crm-select-all").checked = false;
      refreshSubjects();

      crmListBox.querySelectorAll(".crm-cb").forEach(cb => {
        cb.onchange = () => refreshSubjects();
      });
    };

    const refreshSubjects = () => {
      const checkedCrmIds = [...crmListBox.querySelectorAll(".crm-cb:checked")].map(cb => cb.value);
      if (checkedCrmIds.length === 0) {
        subListBox.innerHTML = `<span style="font-size:12px; color:#94a3b8;">Check classroom(s) above to see subjects.</span>`;
        return;
      }

      const assignedSubjectIds = new Set(
        classroomSubjects
          .filter(cs => checkedCrmIds.includes(cs.classroomId))
          .map(cs => cs.subjectId)
      );

      const available = subjects.filter(s => assignedSubjectIds.has(s.id));
      if (available.length === 0) {
        subListBox.innerHTML = `<span style="font-size:12px; color:#dc2626;">No subjects linked to chosen classroom(s) in Classroom Subjects master.</span>`;
        return;
      }

      subListBox.innerHTML = available.map(s => `
        <label style="display:flex; align-items:center; gap:6px; font-size:12px; padding:3px 0; cursor:pointer;">
          <input type="checkbox" class="sub-cb" value="${s.id}" data-name="${s.name}" checked style="width:auto;" />
          <span><strong>${s.code || ''}</strong> ${s.name}</span>
        </label>
      `).join("");
    };

    tabContent.querySelector("#crm-select-all").onchange = (e) => {
      crmListBox.querySelectorAll(".crm-cb").forEach(cb => cb.checked = e.target.checked);
      refreshSubjects();
    };

    tabContent.querySelector("#sub-select-all").onchange = (e) => {
      subListBox.querySelectorAll(".sub-cb").forEach(cb => cb.checked = e.target.checked);
    };

    const addNatureRow = (defaultName = "TE", defaultMax = 60, defaultPass = 24) => {
      const row = document.createElement("div");
      row.className = "nature-item-row";
      row.style.cssText = "display:grid; grid-template-columns: minmax(100px, 2fr) minmax(60px, 1fr) minmax(60px, 1fr) auto; gap:6px; align-items:center; margin-bottom:6px;";
      row.innerHTML = `
        <select class="nat-name-sel" style="font-size:12px; width:100%;">
          ${natures.map(n => `<option value="${n.name}" ${n.name === defaultName ? 'selected' : ''}>${n.name}</option>`).join("")}
          <option value="__new__" style="color:#0284c7; font-weight:bold;">+ Add New...</option>
        </select>
        <input type="number" class="nat-max" value="${defaultMax}" placeholder="Max" min="1" style="font-size:12px; width:100%;" />
        <input type="number" class="nat-pass" value="${defaultPass}" placeholder="Pass" min="0" style="font-size:12px; width:100%;" />
        <button type="button" class="btn-danger btn-sm del-nat-row" style="min-height:30px; min-width:30px; padding:2px 6px;">✕</button>
      `;

      const sel = row.querySelector(".nat-name-sel");
      sel.onchange = async () => {
        if (sel.value === "__new__") {
          const customName = prompt("Enter new Evaluation Nature (e.g. Oral, OMR, Practical, Viva):");
          if (customName && customName.trim()) {
            const clean = customName.trim().toUpperCase();
            const id = "nat_" + clean.toLowerCase().replace(/[^a-z0-9]/g, "_");
            const obj = { id, name: clean };
            await setDocument("assessment_natures", id, obj);
            natures.push(obj);

            naturesBox.querySelectorAll(".nat-name-sel").forEach(s => {
              const current = s === sel ? clean : s.value;
              s.innerHTML = natures.map(n => `<option value="${n.name}">${n.name}</option>`).join("") + `<option value="__new__">+ Add New...</option>`;
              s.value = current;
            });
          } else {
            sel.value = natures[0]?.name || "TE";
          }
        }
      };

      row.querySelector(".del-nat-row").onclick = () => {
        if (naturesBox.querySelectorAll(".nature-item-row").length > 1) {
          row.remove();
        } else {
          UI.toast("At least one evaluation nature is required.", "error");
        }
      };

      naturesBox.appendChild(row);
    };

    tabContent.querySelector("#builder-add-nature-btn").onclick = () => addNatureRow("Oral", 20, 8);

    modeSelect.onchange = () => {
      refreshClassrooms();
      naturesBox.innerHTML = "";
      if (modeSelect.value === "online") {
        addNatureRow("OMR", 50, 20);
        addNatureRow("Viva", 50, 20);
      } else {
        addNatureRow("TE", 60, 24);
        addNatureRow("CE", 20, 8);
      }
    };

    refreshClassrooms();
    addNatureRow("TE", 60, 24);
    addNatureRow("CE", 20, 8);

    tabContent.querySelector("#builder-save-btn").onclick = async (e) => {
      const mode = modeSelect.value;
      const checkedCrms = [...crmListBox.querySelectorAll(".crm-cb:checked")].map(cb => ({
        id: cb.value,
        name: cb.dataset.name,
        classId: cb.dataset.cid,
        className: cb.dataset.cname,
        divCode: cb.dataset.div
      }));

      if (checkedCrms.length === 0) {
        UI.toast("Please select at least one classroom.", "error");
        return;
      }

      const checkedSubs = [...subListBox.querySelectorAll(".sub-cb:checked")].map(cb => ({
        id: cb.value,
        name: cb.dataset.name
      }));

      if (checkedSubs.length === 0) {
        UI.toast("Please select at least one subject.", "error");
        return;
      }

      const modes = [];
      naturesBox.querySelectorAll(".nature-item-row").forEach(r => {
        const name = r.querySelector(".nat-name-sel").value;
        const max = parseInt(r.querySelector(".nat-max").value || 0, 10);
        const pass = parseInt(r.querySelector(".nat-pass").value || 0, 10);
        if (name && name !== "__new__" && max > 0) {
          modes.push({ name, max, pass });
        }
      });

      if (modes.length === 0) {
        UI.toast("Please enter valid evaluation marks.", "error");
        return;
      }

      e.target.disabled = true;
      e.target.textContent = "Saving...";

      try {
        let addedCount = 0;
        checkedCrms.forEach(crm => {
          checkedSubs.forEach(sub => {
            const slotKey = `${crm.id}_${sub.id}`;
            const existingIdx = schedules.findIndex(s => (s.slotKey || `${s.classroomId}_${s.subjectId}`) === slotKey);

            const scheduleEntry = {
              slotKey,
              classroomId: crm.id,
              classroomName: crm.name,
              classId: crm.classId,
              className: crm.className,
              divCode: crm.divCode || "",
              mode,
              subjectId: sub.id,
              subjectName: sub.name,
              modes
            };

            if (existingIdx >= 0) {
              schedules[existingIdx] = scheduleEntry;
            } else {
              schedules.push(scheduleEntry);
            }
            addedCount++;
          });
        });

        await updateDocument("exams", exam.id, { schedules });
        container.querySelector("#ws-sched-count").textContent = schedules.length;
        UI.toast(`Saved ${addedCount} timetable slot(s)!`);
        renderTable();
      } catch (err) {
        UI.toast(err.message, "error");
      } finally {
        e.target.disabled = false;
        e.target.textContent = "💾 Save to Timetable (No Duplicates)";
      }
    };
  }

  // --------------------------------------------------------------------------
  // SUB-TAB 2: MARKS ENTRY STATUS & AUDITS
  // --------------------------------------------------------------------------
  async function renderStatusSubTab() {
    tabContent.innerHTML = `<div style="text-align:center; padding:40px;"><p>Analyzing marks entry progress across all classrooms...</p></div>`;

    const [studentsSnap, resultsSnap] = await Promise.all([
      getCachedDocs(collection(db, "students"), "students"),
      getCachedDocs(query(collection(db, "results"), where("examId", "==", exam.id)), "results", `exam:${exam.id}`)
    ]);

    const allStudents = studentsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const allResults = resultsSnap.docs.map(d => ({ id: d.id, ...d.data() }));

    const uniqueClassroomIds = [...new Set(schedules.map(s => s.classroomId))];

    let totalClassroomsCount = uniqueClassroomIds.length;
    let completedRooms = 0;
    let inProgressRooms = 0;
    let pendingRooms = 0;

    const classroomStatusList = uniqueClassroomIds.map(crmId => {
      const crm = classrooms.find(c => c.id === crmId) || {};
      const scheduledSubjects = schedules.filter(s => s.classroomId === crmId);
      const enrolledStudents = allStudents.filter(st => st.classroomId === crmId && (st.mode || "offline") === (crm.mode || "offline"));

      let totalRequiredSlots = scheduledSubjects.length * enrolledStudents.length;
      let filledSlots = 0;

      enrolledStudents.forEach(st => {
        const studentRes = allResults.find(r => r.studentId === st.id);
        if (studentRes) {
          scheduledSubjects.forEach(sub => {
            if (studentRes[`marks_${sub.subjectId}`]) {
              filledSlots++;
            }
          });
        }
      });

      const pct = totalRequiredSlots > 0 ? Math.round((filledSlots / totalRequiredSlots) * 100) : 0;
      let statusBadge = "";
      if (pct === 100 && totalRequiredSlots > 0) {
        completedRooms++;
        statusBadge = `<span class="badge badge-active">COMPLETED</span>`;
      } else if (pct > 0) {
        inProgressRooms++;
        statusBadge = `<span class="badge" style="background:#fef3c7; color:#92400e;">IN PROGRESS (${pct}%)</span>`;
      } else {
        pendingRooms++;
        statusBadge = `<span class="badge badge-inactive">PENDING</span>`;
      }

      return {
        crmId,
        classroomName: crm.name || crmId,
        mode: crm.mode || "offline",
        studentCount: enrolledStudents.length,
        subjectsCount: scheduledSubjects.length,
        filledSlots,
        totalRequiredSlots,
        pct,
        statusBadge
      };
    });

    tabContent.innerHTML = `
      <!-- Responsive Status Counters -->
      <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap:10px; margin-bottom:18px;">
        <div class="stat-card" style="text-align:center; padding:12px;">
          <div class="stat-val" style="font-size:22px;">${totalClassroomsCount}</div>
          <div class="stat-lbl" style="font-size:11px;">Classrooms</div>
        </div>
        <div class="stat-card" style="text-align:center; padding:12px;">
          <div class="stat-val" style="font-size:22px; color:#16a34a;">${completedRooms}</div>
          <div class="stat-lbl" style="font-size:11px;">Completed</div>
        </div>
        <div class="stat-card" style="text-align:center; padding:12px;">
          <div class="stat-val" style="font-size:22px; color:#d97706;">${inProgressRooms}</div>
          <div class="stat-lbl" style="font-size:11px;">In Progress</div>
        </div>
        <div class="stat-card" style="text-align:center; padding:12px;">
          <div class="stat-val" style="font-size:22px; color:#dc2626;">${pendingRooms}</div>
          <div class="stat-lbl" style="font-size:11px;">Pending</div>
        </div>
      </div>

      <!-- Detailed Classroom Audit -->
      <div class="stat-card" style="padding:16px;">
        <h3 style="margin:0 0 12px 0; font-size:16px;">Classroom Completion Audit</h3>
        <div class="table-wrapper" style="overflow-x:auto; -webkit-overflow-scrolling:touch;">
          <table>
            <thead>
              <tr>
                <th>Classroom</th>
                <th>Mode</th>
                <th>Students</th>
                <th>Subjects</th>
                <th>Marks Entry Progress</th>
                <th>Status</th>
                <th style="text-align:center;">Action</th>
              </tr>
            </thead>
            <tbody>
              ${classroomStatusList.length === 0 ? `<tr><td colspan="7" style="text-align:center; padding:16px;">No classrooms configured in timetable.</td></tr>` : ''}
              ${classroomStatusList.map(item => `
                <tr>
                  <td><strong>${item.classroomName}</strong></td>
                  <td><span class="badge ${item.mode === 'online' ? 'badge-online' : 'badge-offline'}">${item.mode.toUpperCase()}</span></td>
                  <td>${item.studentCount}</td>
                  <td>${item.subjectsCount}</td>
                  <td style="min-width:140px;">
                    <div style="display:flex; justify-content:space-between; font-size:11px; margin-bottom:3px;">
                      <span>${item.filledSlots}/${item.totalRequiredSlots}</span>
                      <strong>${item.pct}%</strong>
                    </div>
                    <div style="height:6px; background:#e2e8f0; border-radius:3px; overflow:hidden;">
                      <div style="width:${item.pct}%; height:100%; background:${item.pct === 100 ? '#16a34a' : (item.pct > 0 ? '#d97706' : '#cbd5e1')};"></div>
                    </div>
                  </td>
                  <td>${item.statusBadge}</td>
                  <td style="text-align:center;">
                    <button class="btn-primary btn-sm jump-entry-btn" data-crm="${item.crmId}" style="min-height:30px;">Enter ➔</button>
                  </td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>
    `;

    tabContent.querySelectorAll(".jump-entry-btn").forEach(btn => {
      btn.onclick = () => {
        const crmId = btn.dataset.crm;
        switchTab(tabBtns[2], "tab-marks-entry");
        setTimeout(() => {
          const crmSelect = tabContent.querySelector("#ws-res-crm");
          if (crmSelect) {
            crmSelect.value = crmId;
            crmSelect.dispatchEvent(new Event("change"));
          }
        }, 50);
      };
    });
  }

  // --------------------------------------------------------------------------
  // SUB-TAB 1: TIMETABLE WORKBENCH
  // (Form First, Scheduled List Second, Dedicated Single-Edit Modal)
  // --------------------------------------------------------------------------
  function renderTimetableSubTab() {
    tabContent.innerHTML = `
      <div style="display:flex; flex-direction:column; gap:20px;">
        
        <!-- SECTION 1 (TOP): BULK TIMETABLE ENTRY CREATOR -->
        <div class="stat-card" style="padding:18px; background:#f8fafc; border:1px solid #cbd5e1;">
          <div style="border-bottom:1px solid #e2e8f0; padding-bottom:8px; margin-bottom:14px;">
            <h3 style="margin:0; color:#064e3b; font-size:17px;">➕ Add Timetable Entries (Bulk Setup)</h3>
            <p style="margin:2px 0 0 0; font-size:12px; color:var(--text-muted);">
              Select mode, tick multiple classrooms and subjects, set your marks breakdown, and save all slots at once.
            </p>
          </div>
          
          <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap:14px;">
            
            <!-- Left: Mode & Classroom Selection -->
            <div>
              <label style="font-size:12px; font-weight:600; display:block;">1. Delivery Mode</label>
              <select id="builder-mode" style="width:100%; margin-top:3px; margin-bottom:10px;">
                <option value="offline">Offline (Campus Classrooms)</option>
                <option value="online">Online (Virtual Classrooms)</option>
              </select>

              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                <label style="font-size:12px; font-weight:600;">2. Select Classrooms</label>
                <label style="font-size:11px; color:var(--primary); cursor:pointer;">
                  <input type="checkbox" id="crm-select-all" style="width:auto; vertical-align:middle;" /> Select All
                </label>
              </div>
              <div id="builder-crm-list" style="max-height:130px; overflow-y:auto; border:1px solid #cbd5e1; border-radius:6px; background:#fff; padding:6px;"></div>
            </div>

            <!-- Right: Subjects & Marks Nature Rows -->
            <div>
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                <label style="font-size:12px; font-weight:600;">3. Select Subjects (Same Marks)</label>
                <label style="font-size:11px; color:var(--primary); cursor:pointer;">
                  <input type="checkbox" id="sub-select-all" style="width:auto; vertical-align:middle;" /> Select All
                </label>
              </div>
              <div id="builder-sub-list" style="max-height:130px; overflow-y:auto; border:1px solid #cbd5e1; border-radius:6px; background:#fff; padding:6px; margin-bottom:10px;"></div>

              <div style="border:1px solid #e2e8f0; border-radius:6px; background:#fff; padding:10px;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                  <label style="font-size:12px; font-weight:600;">4. Evaluation Breakdown</label>
                  <button type="button" class="btn-secondary btn-sm" id="builder-add-nature-btn" style="min-height:28px;">➕ Add Nature</button>
                </div>
                <div id="builder-natures-box"></div>
              </div>
            </div>

          </div>

          <button class="btn-primary" id="builder-save-btn" style="width:100%; min-height:42px; font-weight:600; margin-top:14px;">
            💾 Save to Timetable (No Duplicates)
          </button>
        </div>

        <!-- SECTION 2 (BOTTOM): SCHEDULED SUBJECTS LIST WITH FILTERS & MULTI-DELETE -->
        <div class="stat-card" style="padding:18px;">
          
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:12px;">
            <h3 style="margin:0; font-size:17px;">
              Scheduled Subjects (<span id="tt-count-lbl">${schedules.length}</span>)
            </h3>
            
            <!-- Bulk Action Toolbar (appears when any checkbox is ticked) -->
            <div id="tt-bulk-actions" style="display:none; align-items:center; gap:8px;">
              <span id="tt-selected-count-lbl" style="font-size:12px; font-weight:600; color:#dc2626;">0 selected</span>
              <button class="btn-danger btn-sm" id="tt-bulk-delete-btn" style="min-height:30px; padding:2px 12px;">
                🗑️ Delete Selected
              </button>
            </div>
          </div>

          <!-- Filter Toolbar -->
          <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap:10px; margin-bottom:14px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:6px; padding:10px;">
            <div>
              <label style="font-size:11px; font-weight:600; color:var(--text-muted);">Mode Filter</label>
              <select id="tt-filter-mode" style="width:100%; font-size:12px; margin-top:2px;">
                <option value="all">All Modes</option>
                <option value="offline">Offline Only</option>
                <option value="online">Online Only</option>
              </select>
            </div>

            <div>
              <label style="font-size:11px; font-weight:600; color:var(--text-muted);">Class Filter</label>
              <select id="tt-filter-class" style="width:100%; font-size:12px; margin-top:2px;">
                <option value="all">All Classes</option>
                ${[...new Set(schedules.map(s => s.className || (classes.find(c => c.id === s.classId)?.name)).filter(Boolean))]
                  .map(name => `<option value="${name}">${name}</option>`).join("")}
              </select>
            </div>

            <div>
              <label style="font-size:11px; font-weight:600; color:var(--text-muted);">Search</label>
              <input type="text" id="tt-search" placeholder="Subject / Div..." style="width:100%; font-size:12px; margin-top:2px;" />
            </div>
          </div>

          <!-- Responsive Timetable Table -->
          <div class="table-wrapper" style="max-height:460px; overflow-x:auto; overflow-y:auto; -webkit-overflow-scrolling:touch;">
            <table>
              <thead>
                <tr>
                  <th style="width:36px; text-align:center;">
                    <input type="checkbox" id="tt-select-all" style="width:auto; cursor:pointer;" title="Select All Visible" />
                  </th>
                  <th>Classroom / Div</th>
                  <th>Mode</th>
                  <th>Subject</th>
                  <th>Natures (Max/Pass)</th>
                  <th>Max</th>
                  <th style="text-align:center; min-width:90px;">Actions</th>
                </tr>
              </thead>
              <tbody id="tt-table-body"></tbody>
            </table>
          </div>

        </div>

      </div>
    `;

    // Elements
    const ttBody = tabContent.querySelector("#tt-table-body");
    const modeSelect = tabContent.querySelector("#builder-mode");
    const crmListBox = tabContent.querySelector("#builder-crm-list");
    const subListBox = tabContent.querySelector("#builder-sub-list");
    const naturesBox = tabContent.querySelector("#builder-natures-box");
    const selectAllCb = tabContent.querySelector("#tt-select-all");
    const bulkActionsBar = tabContent.querySelector("#tt-bulk-actions");
    const selectedCountLbl = tabContent.querySelector("#tt-selected-count-lbl");
    const bulkDeleteBtn = tabContent.querySelector("#tt-bulk-delete-btn");

    // 1. Render Timetable List
    const renderTable = () => {
      const modeFilter = tabContent.querySelector("#tt-filter-mode").value;
      const classFilter = tabContent.querySelector("#tt-filter-class").value;
      const term = tabContent.querySelector("#tt-search").value.toLowerCase().trim();

      const filtered = schedules.filter(s => {
        const matchesMode = modeFilter === "all" || (s.mode || "offline") === modeFilter;
        const sClassName = s.className || (classes.find(c => c.id === s.classId)?.name) || "";
        const matchesClass = classFilter === "all" || sClassName === classFilter;
        const matchesSearch = !term ||
          (s.classroomName && s.classroomName.toLowerCase().includes(term)) ||
          (s.subjectName && s.subjectName.toLowerCase().includes(term)) ||
          sClassName.toLowerCase().includes(term);

        return matchesMode && matchesClass && matchesSearch;
      });

      tabContent.querySelector("#tt-count-lbl").textContent = `${filtered.length} of ${schedules.length}`;
      selectAllCb.checked = false;
      syncBulkBar();

      if (filtered.length === 0) {
        ttBody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:18px;">No timetable entries match filter.</td></tr>`;
        return;
      }

      ttBody.innerHTML = filtered.map(s => {
        const key = s.slotKey || `${s.classroomId}_${s.subjectId}`;
        const totalMax = (s.modes || []).reduce((acc, m) => acc + (m.max || 0), 0);
        const modesDesc = (s.modes || []).map(m => `${m.name}(${m.max}/${m.pass})`).join(" | ");
        const crmNameLabel = s.classroomName || `${s.className} - Div ${s.divCode || s.division || ''}`;

        return `
          <tr data-key="${key}">
            <td style="text-align:center;">
              <input type="checkbox" class="tt-row-cb" value="${key}" style="width:auto; cursor:pointer;" />
            </td>
            <td><strong>${crmNameLabel}</strong></td>
            <td><span class="badge ${s.mode === 'online' ? 'badge-online' : 'badge-offline'}">${(s.mode || 'offline').toUpperCase()}</span></td>
            <td><strong>${s.subjectName}</strong></td>
            <td style="font-size:12px; color:#475569;">${modesDesc || '-'}</td>
            <td><strong>${totalMax}</strong></td>
            <td style="text-align:center; white-space:nowrap;">
              <button class="btn-secondary btn-sm edit-slot-btn" data-key="${key}" title="Edit Marks / Natures" style="min-height:28px; padding:2px 8px;">✏️</button>
              <button class="btn-danger btn-sm del-slot-btn" data-key="${key}" title="Delete Slot" style="min-height:28px; padding:2px 8px;">🗑️</button>
            </td>
          </tr>
        `;
      }).join("");

      // Wire Row Checkboxes
      ttBody.querySelectorAll(".tt-row-cb").forEach(cb => {
        cb.onchange = () => syncBulkBar();
      });

      // Wire Single Delete
      ttBody.querySelectorAll(".del-slot-btn").forEach(btn => {
        btn.onclick = async () => {
          const keyToDelete = btn.dataset.key;
          if (confirm("Delete this scheduled subject?")) {
            schedules = schedules.filter(s => (s.slotKey || `${s.classroomId}_${s.subjectId}`) !== keyToDelete);
            await updateDocument("exams", exam.id, { schedules });
            container.querySelector("#ws-sched-count").textContent = schedules.length;
            UI.toast("Timetable slot removed.");
            renderTable();
          }
        };
      });

      // Wire Open Edit Modal
      ttBody.querySelectorAll(".edit-slot-btn").forEach(btn => {
        btn.onclick = () => {
          const key = btn.dataset.key;
          const entry = schedules.find(s => (s.slotKey || `${s.classroomId}_${s.subjectId}`) === key);
          if (entry) openSingleScheduleEditModal(entry);
        };
      });
    };

    // Sync Bulk Delete Bar
    const syncBulkBar = () => {
      const selectedKeys = [...ttBody.querySelectorAll(".tt-row-cb:checked")].map(cb => cb.value);
      if (selectedKeys.length > 0) {
        bulkActionsBar.style.display = "flex";
        selectedCountLbl.textContent = `${selectedKeys.length} selected`;
      } else {
        bulkActionsBar.style.display = "none";
      }
    };

    selectAllCb.onchange = (e) => {
      ttBody.querySelectorAll(".tt-row-cb").forEach(cb => {
        cb.checked = e.target.checked;
      });
      syncBulkBar();
    };

    bulkDeleteBtn.onclick = async () => {
      const selectedKeys = new Set([...ttBody.querySelectorAll(".tt-row-cb:checked")].map(cb => cb.value));
      if (selectedKeys.size === 0) return;

      if (confirm(`Permanently delete ${selectedKeys.size} scheduled subject(s)?`)) {
        schedules = schedules.filter(s => !selectedKeys.has(s.slotKey || `${s.classroomId}_${s.subjectId}`));
        await updateDocument("exams", exam.id, { schedules });
        container.querySelector("#ws-sched-count").textContent = schedules.length;
        UI.toast(`Removed ${selectedKeys.size} timetable slots.`);
        renderTable();
      }
    };

    tabContent.querySelector("#tt-filter-mode").onchange = renderTable;
    tabContent.querySelector("#tt-filter-class").onchange = renderTable;
    tabContent.querySelector("#tt-search").oninput = renderTable;

    // 2. Classrooms & Subjects Checkbox Sync for Bulk Creator
    const refreshClassrooms = () => {
      const mode = modeSelect.value;
      const relevant = classrooms.filter(c => (c.mode || "offline") === mode);

      if (relevant.length === 0) {
        crmListBox.innerHTML = `<span style="font-size:12px; color:#94a3b8;">No ${mode.toUpperCase()} classrooms configured.</span>`;
        subListBox.innerHTML = `<span style="font-size:12px; color:#94a3b8;">Select classrooms first.</span>`;
        return;
      }

      crmListBox.innerHTML = relevant.map(c => `
        <label style="display:flex; align-items:center; gap:6px; font-size:12px; padding:3px 0; cursor:pointer;">
          <input type="checkbox" class="crm-cb" value="${c.id}" 
            data-name="${c.name}" 
            data-cid="${c.classId}" 
            data-cname="${c.className}" 
            data-div="${c.divCode || c.division || ''}" 
            style="width:auto;" />
          <span>${c.name}</span>
        </label>
      `).join("");

      tabContent.querySelector("#crm-select-all").checked = false;
      refreshSubjects();

      crmListBox.querySelectorAll(".crm-cb").forEach(cb => {
        cb.onchange = () => refreshSubjects();
      });
    };

    const refreshSubjects = () => {
      const checkedCrmIds = [...crmListBox.querySelectorAll(".crm-cb:checked")].map(cb => cb.value);
      if (checkedCrmIds.length === 0) {
        subListBox.innerHTML = `<span style="font-size:12px; color:#94a3b8;">Check classroom(s) above to see subjects.</span>`;
        return;
      }

      const assignedSubjectIds = new Set(
        classroomSubjects
          .filter(cs => checkedCrmIds.includes(cs.classroomId))
          .map(cs => cs.subjectId)
      );

      const available = subjects.filter(s => assignedSubjectIds.has(s.id));
      if (available.length === 0) {
        subListBox.innerHTML = `<span style="font-size:12px; color:#dc2626;">No subjects linked to chosen classroom(s) in Classroom Subjects master.</span>`;
        return;
      }

      subListBox.innerHTML = available.map(s => `
        <label style="display:flex; align-items:center; gap:6px; font-size:12px; padding:3px 0; cursor:pointer;">
          <input type="checkbox" class="sub-cb" value="${s.id}" data-name="${s.name}" checked style="width:auto;" />
          <span><strong>${s.code || ''}</strong> ${s.name}</span>
        </label>
      `).join("");
    };

    tabContent.querySelector("#crm-select-all").onchange = (e) => {
      crmListBox.querySelectorAll(".crm-cb").forEach(cb => cb.checked = e.target.checked);
      refreshSubjects();
    };

    tabContent.querySelector("#sub-select-all").onchange = (e) => {
      subListBox.querySelectorAll(".sub-cb").forEach(cb => cb.checked = e.target.checked);
    };

    // Assessment Nature Rows Builder (Bulk Creator)
    const addNatureRow = (defaultName = "TE", defaultMax = 60, defaultPass = 24) => {
      const row = document.createElement("div");
      row.className = "nature-item-row";
      row.style.cssText = "display:grid; grid-template-columns: minmax(100px, 2fr) minmax(60px, 1fr) minmax(60px, 1fr) auto; gap:6px; align-items:center; margin-bottom:6px;";
      row.innerHTML = `
        <select class="nat-name-sel" style="font-size:12px; width:100%;">
          ${natures.map(n => `<option value="${n.name}" ${n.name === defaultName ? 'selected' : ''}>${n.name}</option>`).join("")}
          <option value="__new__" style="color:#0284c7; font-weight:bold;">+ Add New...</option>
        </select>
        <input type="number" class="nat-max" value="${defaultMax}" placeholder="Max" min="1" style="font-size:12px; width:100%;" />
        <input type="number" class="nat-pass" value="${defaultPass}" placeholder="Pass" min="0" style="font-size:12px; width:100%;" />
        <button type="button" class="btn-danger btn-sm del-nat-row" style="min-height:30px; min-width:30px; padding:2px 6px;">✕</button>
      `;

      const sel = row.querySelector(".nat-name-sel");
      sel.onchange = async () => {
        if (sel.value === "__new__") {
          const customName = prompt("Enter new Evaluation Nature (e.g. Oral, OMR, Practical, Viva):");
          if (customName && customName.trim()) {
            const clean = customName.trim().toUpperCase();
            const id = "nat_" + clean.toLowerCase().replace(/[^a-z0-9]/g, "_");
            const obj = { id, name: clean };
            await setDocument("assessment_natures", id, obj);
            natures.push(obj);

            naturesBox.querySelectorAll(".nat-name-sel").forEach(s => {
              const current = s === sel ? clean : s.value;
              s.innerHTML = natures.map(n => `<option value="${n.name}">${n.name}</option>`).join("") + `<option value="__new__">+ Add New...</option>`;
              s.value = current;
            });
          } else {
            sel.value = natures[0]?.name || "TE";
          }
        }
      };

      row.querySelector(".del-nat-row").onclick = () => {
        if (naturesBox.querySelectorAll(".nature-item-row").length > 1) {
          row.remove();
        } else {
          UI.toast("At least one evaluation nature is required.", "error");
        }
      };

      naturesBox.appendChild(row);
    };

    tabContent.querySelector("#builder-add-nature-btn").onclick = () => addNatureRow("Oral", 20, 8);

    modeSelect.onchange = () => {
      refreshClassrooms();
      naturesBox.innerHTML = "";
      if (modeSelect.value === "online") {
        addNatureRow("OMR", 50, 20);
        addNatureRow("Viva", 50, 20);
      } else {
        addNatureRow("TE", 60, 24);
        addNatureRow("CE", 20, 8);
      }
    };

    // 3. Save Bulk Timetable Entries
    tabContent.querySelector("#builder-save-btn").onclick = async (e) => {
      const mode = modeSelect.value;
      const checkedCrms = [...crmListBox.querySelectorAll(".crm-cb:checked")].map(cb => ({
        id: cb.value,
        name: cb.dataset.name,
        classId: cb.dataset.cid,
        className: cb.dataset.cname,
        divCode: cb.dataset.div
      }));

      if (checkedCrms.length === 0) {
        UI.toast("Please select at least one classroom.", "error");
        return;
      }

      const checkedSubs = [...subListBox.querySelectorAll(".sub-cb:checked")].map(cb => ({
        id: cb.value,
        name: cb.dataset.name
      }));

      if (checkedSubs.length === 0) {
        UI.toast("Please select at least one subject.", "error");
        return;
      }

      const modes = [];
      naturesBox.querySelectorAll(".nature-item-row").forEach(r => {
        const name = r.querySelector(".nat-name-sel").value;
        const max = parseInt(r.querySelector(".nat-max").value || 0, 10);
        const pass = parseInt(r.querySelector(".nat-pass").value || 0, 10);
        if (name && name !== "__new__" && max > 0) {
          modes.push({ name, max, pass });
        }
      });

      if (modes.length === 0) {
        UI.toast("Please enter valid evaluation marks.", "error");
        return;
      }

      e.target.disabled = true;
      e.target.textContent = "Saving...";

      try {
        let addedCount = 0;
        checkedCrms.forEach(crm => {
          checkedSubs.forEach(sub => {
            const slotKey = `${crm.id}_${sub.id}`;
            const existingIdx = schedules.findIndex(s => (s.slotKey || `${s.classroomId}_${s.subjectId}`) === slotKey);

            const scheduleEntry = {
              slotKey,
              classroomId: crm.id,
              classroomName: crm.name,
              classId: crm.classId,
              className: crm.className,
              divCode: crm.divCode || "",
              mode,
              subjectId: sub.id,
              subjectName: sub.name,
              modes
            };

            if (existingIdx >= 0) {
              schedules[existingIdx] = scheduleEntry;
            } else {
              schedules.push(scheduleEntry);
            }
            addedCount++;
          });
        });

        await updateDocument("exams", exam.id, { schedules });
        container.querySelector("#ws-sched-count").textContent = schedules.length;
        UI.toast(`Saved ${addedCount} timetable slot(s)!`);
        renderTable();
      } catch (err) {
        UI.toast(err.message, "error");
      } finally {
        e.target.disabled = false;
        e.target.textContent = "💾 Save to Timetable (No Duplicates)";
      }
    };

    // 4. DEDICATED SINGLE-ENTRY EDIT MODAL
    function openSingleScheduleEditModal(entry) {
      const slotKey = entry.slotKey || `${entry.classroomId}_${entry.subjectId}`;
      const crmLabel = entry.classroomName || `${entry.className} - Div ${entry.divCode || ''}`;

      UI.showModal(`✏️ Edit Timetable Slot`, `
        <div style="background:#f1f5f9; padding:10px 12px; border-radius:6px; margin-bottom:12px; font-size:13px;">
          <div>Classroom: <strong>${crmLabel}</strong> <span class="badge ${entry.mode === 'online' ? 'badge-online' : 'badge-offline'}">${(entry.mode || 'offline').toUpperCase()}</span></div>
          <div style="margin-top:2px;">Subject: <strong>${entry.subjectName}</strong></div>
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <label style="font-size:12px; font-weight:600;">Evaluation Breakdown & Marks</label>
          <button type="button" class="btn-secondary btn-sm" id="edit-modal-add-nat-btn">➕ Add Nature</button>
        </div>

        <div id="edit-modal-natures-box" style="border:1px solid #e2e8f0; border-radius:6px; background:#fff; padding:10px; max-height:220px; overflow-y:auto;"></div>
      `, async () => {
        const modalNaturesBox = document.getElementById("edit-modal-natures-box");
        const updatedModes = [];

        modalNaturesBox.querySelectorAll(".modal-nat-row").forEach(r => {
          const name = r.querySelector(".nat-sel").value;
          const max = parseInt(r.querySelector(".nat-max").value || 0, 10);
          const pass = parseInt(r.querySelector(".nat-pass").value || 0, 10);
          if (name && max > 0) {
            updatedModes.push({ name, max, pass });
          }
        });

        if (updatedModes.length === 0) {
          throw new Error("At least one valid evaluation nature with max marks is required.");
        }

        const idx = schedules.findIndex(s => (s.slotKey || `${s.classroomId}_${s.subjectId}`) === slotKey);
        if (idx >= 0) {
          schedules[idx].modes = updatedModes;
          await updateDocument("exams", exam.id, { schedules });
          UI.toast("Timetable slot updated successfully!");
          renderTable();
        }
      });

      // Populate Nature Rows inside Modal
      const modalNaturesBox = document.getElementById("edit-modal-natures-box");

      const addModalNatureRow = (mName = "TE", mMax = 60, mPass = 24) => {
        const row = document.createElement("div");
        row.className = "modal-nat-row";
        row.style.cssText = "display:grid; grid-template-columns: minmax(100px, 2fr) minmax(60px, 1fr) minmax(60px, 1fr) auto; gap:6px; align-items:center; margin-bottom:6px;";
        row.innerHTML = `
          <select class="nat-sel" style="font-size:12px; width:100%;">
            ${natures.map(n => `<option value="${n.name}" ${n.name === mName ? 'selected' : ''}>${n.name}</option>`).join("")}
          </select>
          <input type="number" class="nat-max" value="${mMax}" placeholder="Max" min="1" style="font-size:12px; width:100%;" />
          <input type="number" class="nat-pass" value="${mPass}" placeholder="Pass" min="0" style="font-size:12px; width:100%;" />
          <button type="button" class="btn-danger btn-sm del-modal-nat-row" style="min-height:28px; min-width:28px; padding:2px 6px;">✕</button>
        `;

        row.querySelector(".del-modal-nat-row").onclick = () => {
          if (modalNaturesBox.querySelectorAll(".modal-nat-row").length > 1) {
            row.remove();
          } else {
            alert("At least one evaluation nature is required.");
          }
        };

        modalNaturesBox.appendChild(row);
      };

      document.getElementById("edit-modal-add-nat-btn").onclick = () => addModalNatureRow("Oral", 20, 8);

      // Pre-fill existing modes
      (entry.modes || []).forEach(m => addModalNatureRow(m.name, m.max, m.pass));
      if (!entry.modes || entry.modes.length === 0) {
        addModalNatureRow("TE", 60, 24);
      }
    }

    // Initial load setup
    refreshClassrooms();
    addNatureRow("TE", 60, 24);
    addNatureRow("CE", 20, 8);
    renderTable();
  }
  // --------------------------------------------------------------------------
  // SUB-TAB 3: DIRECT MARKS ENTRY SHEET
  // --------------------------------------------------------------------------
  async function renderMarksEntrySubTab() {
    const uniqueClassrooms = [...new Set(schedules.map(s => s.classroomId))].map(id => classrooms.find(c => c.id === id)).filter(Boolean);

    tabContent.innerHTML = `
      <div style="background:#fff; border:1px solid #e2e8f0; border-radius:8px; padding:14px; margin-bottom:16px;">
        <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap:10px; align-items:flex-end;">
          <div>
            <label style="font-size:12px; font-weight:600;">1. Classroom</label>
            <select id="ws-res-crm" style="width:100%; margin-top:3px;">
              ${uniqueClassrooms.length === 0 ? `<option value="">No classrooms scheduled</option>` : ''}
              ${uniqueClassrooms.map(c => `<option value="${c.id}" data-mode="${c.mode||'offline'}">${c.name} [${(c.mode||'offline').toUpperCase()}]</option>`).join("")}
            </select>
          </div>

          <div>
            <label style="font-size:12px; font-weight:600;">2. Subject</label>
            <select id="ws-res-sub" style="width:100%; margin-top:3px;"></select>
          </div>

          <div>
            <button class="btn-primary" id="ws-load-sheet-btn" style="width:100%; min-height:38px;">Open Marks Sheet</button>
          </div>
        </div>
      </div>

      <div id="ws-sheet-area"></div>
    `;

    const crmSel = tabContent.querySelector("#ws-res-crm");
    const subSel = tabContent.querySelector("#ws-res-sub");
    const sheetArea = tabContent.querySelector("#ws-sheet-area");

    const syncSubjects = () => {
      const crmId = crmSel.value;
      const scheduledInCrm = schedules.filter(s => s.classroomId === crmId);
      if (scheduledInCrm.length === 0) {
        subSel.innerHTML = `<option value="">-- No scheduled subjects --</option>`;
      } else {
        subSel.innerHTML = scheduledInCrm.map(s => `<option value="${s.subjectId}">${s.subjectName}</option>`).join("");
      }
    };

    crmSel.onchange = syncSubjects;
    syncSubjects();

    tabContent.querySelector("#ws-load-sheet-btn").onclick = async () => {
      const crmId = crmSel.value;
      const subjectId = subSel.value;
      if (!crmId || !subjectId) {
        sheetArea.innerHTML = `<p style="color:red; padding:10px;">Select both classroom and subject.</p>`;
        return;
      }

      const crm = classrooms.find(c => c.id === crmId) || {};
      const sched = schedules.find(s => s.classroomId === crmId && s.subjectId === subjectId);
      const modes = sched?.modes || [{ name: "Marks", max: 100, pass: 40 }];
      const totalSubjectMax = modes.reduce((acc, m) => acc + (m.max || 0), 0);

      sheetArea.innerHTML = `<p style="padding:10px;">Loading student roster...</p>`;

      const [stSnap, resSnap] = await Promise.all([
        getCachedDocs(query(collection(db, "students"), where("classroomId", "==", crmId)), "students"),
        getCachedDocs(query(collection(db, "results"), where("examId", "==", exam.id), where("classroomId", "==", crmId)), "results", `exam:${exam.id}`)
      ]);

      const students = stSnap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(st => (st.mode || "offline").toLowerCase() === (crm.mode || "offline").toLowerCase())
        .sort((a,b) => parseInt(a.admissionNo || 0, 10) - parseInt(b.admissionNo || 0, 10));

      if (students.length === 0) {
        sheetArea.innerHTML = `<p style="padding:10px;">No students enrolled in <strong>${crm.name}</strong>.</p>`;
        return;
      }

      const existingRecords = {};
      resSnap.docs.forEach(d => { existingRecords[d.data().studentId] = d.data(); });

      sheetArea.innerHTML = `
        <div style="background:#fff; border:1px solid #e2e8f0; padding:12px; border-radius:8px; margin-bottom:12px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
          <div>
            <strong>${exam.name}</strong> • <u>${sched?.subjectName}</u> (${crm.name})
            <span class="badge ${crm.mode === 'online' ? 'badge-online' : 'badge-offline'}" style="margin-left:8px;">${(crm.mode||'offline').toUpperCase()}</span>
          </div>
          <div><strong>Max Marks: ${totalSubjectMax}</strong></div>
        </div>

        <div class="table-wrapper" style="overflow-x:auto; -webkit-overflow-scrolling:touch;">
          <table>
            <thead>
              <tr>
                <th>Adm No</th>
                <th>Student Name</th>
                ${modes.map(m => `<th>${m.name} (${m.max}/${m.pass})</th>`).join("")}
                <th>Total</th>
                <th>Grade</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              ${students.map(st => {
                const docData = existingRecords[st.id] || {};
                const rec = docData[`marks_${subjectId}`] || { modeMarks: {}, isAbsent: false, total: 0, grade: "F", isPassed: false };
                return `
                  <tr data-sid="${st.id}" data-adm="${st.admissionNo}" data-name="${st.name}" data-dob="${st.dob}">
                    <td><strong>${st.admissionNo}</strong></td>
                    <td style="white-space:nowrap;">${st.name}</td>
                    ${modes.map((m, idx) => `
                      <td>
                        <input type="text" class="mark-input" data-idx="${idx}" data-max="${m.max}" data-pass="${m.pass}" value="${rec.isAbsent ? 'AB' : (rec.modeMarks ? (rec.modeMarks[m.name] ?? '') : '')}" placeholder="0-${m.max} or 00" style="width:70px; min-height:32px; font-size:13px;" />
                      </td>
                    `).join("")}
                    <td class="st-total"><strong>${rec.isAbsent ? 'AB' : rec.total}</strong></td>
                    <td class="st-grade"><span class="badge ${rec.isAbsent ? 'badge-inactive' : (rec.grade === 'F' ? 'badge-inactive' : 'badge-active')}">${rec.isAbsent ? 'AB' : rec.grade}</span></td>
                    <td class="st-status"><span class="badge ${rec.isPassed ? 'badge-active' : 'badge-inactive'}">${rec.isAbsent ? 'ABSENT' : (rec.isPassed ? 'PASSED' : 'FAILED')}</span></td>
                  </tr>
                `;
              }).join("")}
            </tbody>
          </table>
        </div>

        <div style="margin-top:16px; display:flex; justify-content:flex-end;">
          <button class="btn-primary" id="save-ws-marks-btn" style="min-height:40px; padding:0 24px;">Save Marks</button>
        </div>
      `;

      sheetArea.querySelectorAll("tbody tr").forEach(row => {
        const inputs = row.querySelectorAll(".mark-input");
        inputs.forEach(input => {
          input.oninput = (e) => {
            const rawVal = e.target.value.trim().toUpperCase();
            const maxVal = parseFloat(e.target.dataset.max);
            const isAbsentInput = rawVal === "00" || rawVal === "AB";

            if (!isAbsentInput && rawVal !== "") {
              const num = parseFloat(rawVal);
              if (isNaN(num) || num < 0) e.target.value = "0";
              else if (num > maxVal) e.target.value = maxVal;
            }

            let tot = 0;
            let passed = true;
            let isRowAbsent = false;

            inputs.forEach(inp => {
              const valStr = inp.value.trim().toUpperCase();
              if (valStr === "00" || valStr === "AB") isRowAbsent = true;
              else {
                const numeric = parseFloat(valStr || 0);
                tot += numeric;
                if (numeric < parseFloat(inp.dataset.pass)) passed = false;
              }
            });

            if (isRowAbsent) {
              row.querySelector(".st-total strong").textContent = "AB";
              row.querySelector(".st-grade span").textContent = "AB";
              row.querySelector(".st-grade span").className = "badge badge-inactive";
              row.querySelector(".st-status span").textContent = "ABSENT";
              row.querySelector(".st-status span").className = "badge badge-inactive";
            } else {
              const pct = totalSubjectMax > 0 ? (tot / totalSubjectMax) * 100 : 0;
              const { grade } = calculateGrade(pct);
              row.querySelector(".st-total strong").textContent = tot;
              row.querySelector(".st-grade span").textContent = grade;
              row.querySelector(".st-grade span").className = `badge ${grade === 'F' ? 'badge-inactive' : 'badge-active'}`;
              row.querySelector(".st-status span").textContent = passed ? "PASSED" : "FAILED";
              row.querySelector(".st-status span").className = `badge ${passed ? 'badge-active' : 'badge-inactive'}`;
            }
          };
        });
      });

      sheetArea.querySelector("#save-ws-marks-btn").onclick = async (e) => {
        e.target.disabled = true;
        e.target.textContent = "Saving...";

        const timestamp = new Date().toISOString();
        const rows = sheetArea.querySelectorAll("tbody tr");

        for (const r of rows) {
          const studentId = r.dataset.sid;
          const admissionNo = r.dataset.adm;
          const studentName = r.dataset.name;
          const dob = r.dataset.dob;

          const modeMarks = {};
          let total = 0;
          let isPassed = true;
          let isAbsent = false;

          const inputs = r.querySelectorAll(".mark-input");
          inputs.forEach((inp, idx) => {
            const m = modes[idx];
            const raw = inp.value.trim().toUpperCase();
            if (raw === "00" || raw === "AB") {
              isAbsent = true;
              modeMarks[m.name] = "AB";
              isPassed = false;
            } else {
              const val = parseFloat(raw || 0);
              modeMarks[m.name] = val;
              total += val;
              if (val < m.pass) isPassed = false;
            }
          });

          const pct = totalSubjectMax > 0 ? (total / totalSubjectMax) * 100 : 0;
          const { grade, remark } = isAbsent ? { grade: "AB", remark: "Absent" } : calculateGrade(pct);

          await setDocument("results", `${exam.id}_${studentId}`, {
            examId: exam.id,
            examName: exam.name,
            studentId,
            admissionNo,
            studentName,
            classroomId: crmId,
            classroomName: crm.name,
            lastUpdated: timestamp,
            [`marks_${subjectId}`]: {
              subjectId,
              subjectName: sched?.subjectName,
              modeMarks,
              isAbsent,
              total: isAbsent ? "AB" : total,
              grade,
              remark,
              isPassed: isAbsent ? false : isPassed
            }
          }, { merge: true });

          await setDocument("public_results", `${admissionNo}_${exam.id}_${subjectId}`, {
            admissionNo,
            dob,
            examId,
            examName: exam.name,
            subjectName: sched?.subjectName,
            studentName,
            modeMarks,
            total: isAbsent ? "AB" : total,
            grade,
            remark,
            isPassed: isAbsent ? false : isPassed,
            isPublished: exam.isPublished || false
          });
        }

        UI.toast("Marks updated successfully!");
        e.target.disabled = false;
        e.target.textContent = "Save Marks";
      };
    };
  }

  // Render first tab by default
  renderTimetableSubTab();
}

// Add or replace the setActiveExam helper in your exams module
async function setActiveExamSession(targetExamId, allExams) {
  const batch = writeBatch(db);
  
  // Set target to active, all others to inactive
  allExams.forEach(e => {
    const isTarget = e.id === targetExamId;
    batch.update(doc(db, "exams", e.id), {
      isActive: isTarget,
      updatedAt: new Date().toISOString()
    });
  });

  await commitTrackedBatch(batch, ["exams"]);
  UI.toast("Active exam session updated!");
}