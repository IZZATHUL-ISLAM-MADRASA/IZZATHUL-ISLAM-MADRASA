import { collection } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import { db, getCachedDocs } from "../core/firebase-config.js";
import { getActiveAcademicYear } from "../core/db.js";
import { getmyclassRooms } from "../core/utils.js";

const staffShortcuts = [
  { id: "students", title: "Students Directory", description: "View students in your class-charge classrooms." },
  { id: "mark-entry", title: "Marks & Exam Attendance", description: "Enter marks and manage examination attendance." },
  { id: "attendance", title: "Attendance Register", description: "Record daily attendance and view registers." },
  { id: "consolidated-results", title: "Class Results & Rankings", description: "Review class performance and rankings." },
  { id: "report-card", title: "Report Card Generator", description: "Prepare and print student report cards." }
];

export const StaffDashboardModule = {
  id: "staff-dashboard",
  title: "Staff Dashboard",
  roles: ["staff"],

  async render(container, user, moduleIcons = {}) {
    container.innerHTML = `
      <div class="staff-dashboard-loading" role="status">Loading your staff dashboard...</div>
    `;

    try {
      const [classroomsSnap, allocationsSnap, studentsSnap, examsSnap, activeYear] = await Promise.all([
        getCachedDocs(collection(db, "classrooms"), "classrooms"),
        getCachedDocs(collection(db, "classroom_subjects"), "classroom_subjects"),
        getCachedDocs(collection(db, "students"), "students"),
        getCachedDocs(collection(db, "exams"), "exams"),
        getActiveAcademicYear()
      ]);

      const allClassrooms = classroomsSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      const allocations = allocationsSnap.docs.map(doc => doc.data());
      const classChargeRooms = getmyclassRooms(user, allClassrooms, []);
      const teachingRooms = getmyclassRooms(user, allClassrooms, allocations);
      const classChargeRoomIds = new Set(classChargeRooms.map(room => room.id));
      const studentCount = studentsSnap.docs.filter(doc =>
        classChargeRoomIds.has(doc.data().classroomId)
      ).length;
      const publishedExamCount = examsSnap.docs.filter(doc => doc.data().isPublished).length;
      const today = new Intl.DateTimeFormat("en", {
        weekday: "long",
        day: "numeric",
        month: "long"
      }).format(new Date());

      container.innerHTML = `
        <div class="staff-dashboard">
          <section class="staff-dashboard-hero">
            <div>
              <span class="staff-dashboard-eyebrow">STAFF WORKSPACE · ${today}</span>
              <h2>Welcome back, <span id="staff-dashboard-name"></span></h2>
              <p>Your classes, student records, attendance, and exam tools in one place.</p>
            </div>
            <div class="staff-dashboard-year">
              <span>ACADEMIC YEAR</span>
              <strong id="staff-dashboard-year"></strong>
            </div>
          </section>

          <section class="staff-dashboard-stats" aria-label="Staff overview">
            <article class="staff-dashboard-stat">
              <span class="staff-dashboard-stat-icon">🏫</span>
              <span class="staff-dashboard-stat-label">My class-charge classrooms</span>
              <strong>${classChargeRooms.length}</strong>
            </article>
            <article class="staff-dashboard-stat">
              <span class="staff-dashboard-stat-icon">👥</span>
              <span class="staff-dashboard-stat-label">Students in my classes</span>
              <strong>${studentCount}</strong>
            </article>
            <article class="staff-dashboard-stat">
              <span class="staff-dashboard-stat-icon">📚</span>
              <span class="staff-dashboard-stat-label">Teaching classrooms</span>
              <strong>${teachingRooms.length}</strong>
            </article>
            <article class="staff-dashboard-stat">
              <span class="staff-dashboard-stat-icon">🗓️</span>
              <span class="staff-dashboard-stat-label">Published examinations</span>
              <strong>${publishedExamCount}</strong>
            </article>
          </section>

          <section class="staff-dashboard-shortcuts">
            <div class="staff-dashboard-section-heading">
              <div>
                <h3>Quick access</h3>
                <p>Open a staff module to continue your work.</p>
              </div>
            </div>
            <div class="staff-dashboard-shortcut-grid">
              ${staffShortcuts.map(item => `
                <button type="button" class="staff-dashboard-shortcut" data-module-target="${item.id}">
                  <span class="staff-dashboard-shortcut-icon">${moduleIcons[item.id] || "📌"}</span>
                  <span class="staff-dashboard-shortcut-copy">
                    <strong>${item.title}</strong>
                    <span>${item.description}</span>
                  </span>
                  <span class="staff-dashboard-shortcut-arrow" aria-hidden="true">→</span>
                </button>
              `).join("")}
            </div>
          </section>
        </div>
      `;

      container.querySelector("#staff-dashboard-name").textContent = user.name || user.username || "Ustadh";
      container.querySelector("#staff-dashboard-year").textContent = activeYear?.name || "Not set";
      container.querySelectorAll("[data-module-target]").forEach(button => {
        button.onclick = () => {
          document.querySelector(`.portal-nav a[data-id="${button.dataset.moduleTarget}"]`)?.click();
        };
      });
    } catch (error) {
      console.error("Unable to load staff dashboard data.", error);
      container.innerHTML = `
        <div class="staff-dashboard-error" role="alert">
          <strong>Dashboard details could not be loaded.</strong>
          <span>Please try again or open a module from the navigation menu.</span>
          <button type="button" class="btn-secondary btn-sm" id="retry-staff-dashboard">Retry</button>
        </div>
      `;
      container.querySelector("#retry-staff-dashboard").onclick = () => this.render(container, user, moduleIcons);
    }
  }
};
