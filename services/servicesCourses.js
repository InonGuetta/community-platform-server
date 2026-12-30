// @ts-check
import { pool } from "../db/pool.js";
import { withTransaction } from "../db/transaction.js";
import { notFound, badRequest, conflict, ERROR_CODES } from "../lib/AppError.js";
import { escapeLike } from "../lib/sqlLike.js";
import { requireTitle } from "../lib/validate.js";

const TITLE_MAX = 255; // matches VARCHAR(255)

// Counts come from the list query itself rather than a second round trip per
// course, so the management screen can show "how many students / how many
// lessons" without an N+1. The waiting requests are counted exactly as
// getPendingJoinRequests lists them — a deactivated account's is in neither, or
// the card would promise a request its own dialog does not show.
const LIST_COLUMNS = `
  c.*,
  u.display_name AS lecturer_name,
  (SELECT COUNT(*)::int FROM enrollments e WHERE e.course_id = c.id) AS student_count,
  (SELECT COUNT(*)::int FROM media_items m WHERE m.course_id = c.id) AS media_count,
  (SELECT COUNT(*)::int FROM course_join_requests r JOIN users ru ON ru.id = r.user_id
    WHERE r.course_id = c.id AND r.status = 'pending' AND ru.is_active = TRUE) AS pending_join_count,
  (SELECT MIN(r.created_at) FROM course_join_requests r JOIN users ru ON ru.id = r.user_id
    WHERE r.course_id = c.id AND r.status = 'pending' AND ru.is_active = TRUE) AS oldest_join_request_at`;

// The catalogue. `activeOnly` is for a reader who does not manage courses: a
// closed course is an administrative state, not something to browse. The
// controller also strips student_count for that reader — see publicCourse.
export const getAllCourses = async ({ activeOnly = false } = {}) => {
  const result = await pool.query(
    `SELECT ${LIST_COLUMNS}
     FROM courses c LEFT JOIN users u ON c.lecturer_id = u.id
     ${activeOnly ? "WHERE c.is_active = TRUE" : ""}
     ORDER BY c.created_at DESC`
  );
  return result.rows;
};

export const getCourseById = async (id) => {
  const result = await pool.query(
    `SELECT ${LIST_COLUMNS}
     FROM courses c LEFT JOIN users u ON c.lecturer_id = u.id
     WHERE c.id=$1`,
    [id]
  );
  if (result.rows.length === 0) throw notFound("Course not found", ERROR_CODES.COURSE_NOT_FOUND);
  return result.rows[0];
};

// A course's lecturer must actually be a lecturer or an admin. Without this the
// field accepts any user id, including a student's, and the course then shows a
// student's name as the person teaching it.
export const assertValidLecturer = async (lecturerId) => {
  if (lecturerId === undefined || lecturerId === null) return;
  const { rows } = await pool.query(
    "SELECT role FROM users WHERE id=$1 AND is_active=TRUE",
    [lecturerId]
  );
  if (rows.length === 0) throw badRequest("Lecturer not found");
  if (rows[0].role === "student") throw badRequest("A student cannot be a course lecturer");
};

export const createCourse = async (data) => {
  const { title, description, lecturerId } = data;
  const cleanedTitle = requireTitle(title, "Course", TITLE_MAX);
  await assertValidLecturer(lecturerId);

  const result = await pool.query(
    `INSERT INTO courses (title, description, lecturer_id)
     VALUES ($1, $2, $3) RETURNING *`,
    [cleanedTitle, description ?? null, lecturerId ?? null]
  );
  return getCourseById(result.rows[0].id);
};

export const updateCourse = async (id, data) => {
  const { title, description, lecturerId, isActive, setLecturer = false } = data;

  // COALESCE means "leave it alone when the field wasn't sent", matching how
  // updateUser and updateMedia already behave.
  const cleanedTitle = title === undefined || title === null ? null : requireTitle(title, "Course", TITLE_MAX);
  if (lecturerId !== undefined && lecturerId !== null) await assertValidLecturer(lecturerId);
  if (isActive !== undefined && isActive !== null && typeof isActive !== "boolean") {
    throw badRequest("isActive must be a boolean");
  }

  // lecturer_id uses CASE rather than COALESCE, for the reason updateMedia
  // gives: COALESCE reads null as "leave it alone", so a course could be
  // reassigned but never detached. `setLecturer` says the caller named the field.
  const result = await pool.query(
    `UPDATE courses SET
       title       = COALESCE($1, title),
       description = COALESCE($2, description),
       lecturer_id = CASE WHEN $6::boolean THEN $3::int ELSE lecturer_id END,
       is_active   = COALESCE($4, is_active)
     WHERE id=$5 RETURNING id`,
    [cleanedTitle, description ?? null, lecturerId ?? null, isActive ?? null, id, setLecturer]
  );
  if (result.rows.length === 0) throw notFound("Course not found", ERROR_CODES.COURSE_NOT_FOUND);
  return getCourseById(id);
};

// Enrollments cascade away with the course; media does not — its course_id is
// set to NULL rather than somebody's uploads being deleted with the course.
//
// But a published lesson with no course is the general library, which EVERY
// student sees (lib/permissions.js). So the course's lessons go back to drafts
// first, in the same transaction: what was for one course's students is seen by
// its uploader and the admins until somebody publishes it again on purpose.
//
// `onlyIfEmpty` is a lecturer's delete: a course with students or lessons is
// refused, and closed instead (is_active). The row is locked before it is
// counted, so nobody can be enrolled between the count and the delete.
export const deleteCourse = async (id, { onlyIfEmpty = false } = {}) =>
  withTransaction(async (client) => {
    const { rows } = await client.query("SELECT id FROM courses WHERE id = $1 FOR UPDATE", [id]);
    if (rows.length === 0) throw notFound("Course not found", ERROR_CODES.COURSE_NOT_FOUND);

    if (onlyIfEmpty) {
      const { rows: [used] } = await client.query(
        `SELECT EXISTS (SELECT 1 FROM enrollments WHERE course_id = $1)
             OR EXISTS (SELECT 1 FROM media_items WHERE course_id = $1) AS in_use`,
        [id]
      );
      if (used?.in_use) {
        throw conflict("A course with students or lessons can only be closed", ERROR_CODES.COURSE_NOT_EMPTY);
      }
    }

    const { rowCount } = await client.query(
      "UPDATE media_items SET is_published = FALSE WHERE course_id = $1 AND is_published = TRUE",
      [id]
    );
    await client.query("DELETE FROM courses WHERE id = $1", [id]);
    return { deleted: true, id: rows[0].id, lessonsUnpublished: rowCount ?? 0 };
  });

// ── Enrollments ─────────────────────────────────────────────────────────────

export const getCourseStudents = async (courseId) => {
  await getCourseById(courseId); // 404s for an unknown course instead of []
  const result = await pool.query(
    `SELECT u.id, u.email, u.display_name, u.is_active, e.enrolled_at
     FROM enrollments e JOIN users u ON e.student_id = u.id
     WHERE e.course_id=$1
     ORDER BY u.display_name`,
    [courseId]
  );
  return result.rows;
};

// Just the ids, for the visibility rule. The full rows below are for a screen;
// this is for a WHERE clause, and shipping a dozen columns per course to build an
// int[] would be waste on every archive load.
//
// An empty array is a real answer — a student enrolled in nothing — and callers
// must treat it as such rather than as "unknown", which is what `null` means to
// the predicate this feeds.
export const getEnrolledCourseIds = async (studentId) => {
  const result = await pool.query(
    "SELECT course_id FROM enrollments WHERE student_id=$1",
    [studentId]
  );
  return result.rows.map((row) => Number(row.course_id));
};

// Who a course's announcement goes to, and the name it goes out under — the
// person writing, who may be an admin and not the course's lecturer.
export const getAnnouncementParties = async (courseId, senderId) => {
  const [students, sender] = await Promise.all([
    pool.query("SELECT student_id FROM enrollments WHERE course_id = $1 AND student_id <> $2", [courseId, senderId]),
    pool.query("SELECT display_name FROM users WHERE id = $1", [senderId]),
  ]);
  return {
    studentIds: students.rows.map((row) => Number(row.student_id)),
    senderName: sender.rows[0]?.display_name ?? null,
  };
};

// The courses one student belongs to, in full. This is what the "my courses"
// screen renders.
// media_count rides along for the same reason LIST_COLUMNS carries it: the card
// that renders one of these says how many lessons the course holds, and asking
// per card would be a request each. student_count is deliberately NOT here — a
// student has no business knowing who else is enrolled.
export const getStudentCourses = async (studentId) => {
  const result = await pool.query(
    `SELECT c.*, u.display_name AS lecturer_name, e.enrolled_at,
            (SELECT COUNT(*)::int FROM media_items m
              WHERE m.course_id = c.id AND m.is_published) AS media_count
     FROM enrollments e
     JOIN courses c ON e.course_id = c.id
     LEFT JOIN users u ON c.lecturer_id = u.id
     WHERE e.student_id=$1
     ORDER BY c.title`,
    [studentId]
  );
  return result.rows;
};

export const enrollStudent = async (courseId, studentId) => {
  await getCourseById(courseId);

  const { rows } = await pool.query(
    "SELECT role FROM users WHERE id=$1 AND is_active=TRUE",
    [studentId]
  );
  if (rows.length === 0) throw badRequest("Student not found");

  try {
    const result = await pool.query(
      `INSERT INTO enrollments (student_id, course_id) VALUES ($1, $2) RETURNING *`,
      [studentId, courseId]
    );
    return result.rows[0];
  } catch (err) {
    // The UNIQUE(student_id, course_id) index is the real guard against a double
    // enrollment; a pre-check would still lose a race between two admins.
    if (err?.code === "23505") throw conflict("Student is already enrolled in this course");
    throw err;
  }
};

// Several at once, in one statement: whoever is already in the course, is no
// longer active, or is its own lecturer is left out rather than failing the
// rest. Answers the ids that did join.
export const enrollStudents = async (courseId, studentIds) => {
  const { rows } = await pool.query(
    `INSERT INTO enrollments (student_id, course_id)
     SELECT u.id, c.id
       FROM courses c JOIN users u ON u.id = ANY($2::int[])
      WHERE c.id = $1 AND u.is_active = TRUE AND u.id IS DISTINCT FROM c.lecturer_id
     ON CONFLICT (student_id, course_id) DO NOTHING
     RETURNING student_id`,
    [courseId, studentIds]
  );
  return rows.map((row) => Number(row.student_id));
};

export const unenrollStudent = async (courseId, studentId) => {
  const result = await pool.query(
    "DELETE FROM enrollments WHERE course_id=$1 AND student_id=$2 RETURNING id",
    [courseId, studentId]
  );
  if (result.rows.length === 0) throw notFound("Enrollment not found");
  return { removed: true, courseId: Number(courseId), studentId: Number(studentId) };
};

// ── The lecturer's own view of who learns with them ─────────────────────────

// Every distinct person enrolled in ANY course this lecturer teaches, with the
// courses each of them is in.
//
// Grouped rather than returned per enrolment, and that is the whole point: a
// student in three of this lecturer's courses is ONE student, not three rows.
// The ungrouped version reads as a roster of thirty when the lecturer has ten
// people, which is exactly the confusion this screen exists to remove.
//
// json_agg over a JOIN rather than a second query per student: the courses are
// wanted for every row, so N+1 would be N+1.
export const getStudentsOfLecturer = async (lecturerId) => {
  const result = await pool.query(
    `SELECT u.id, u.email, u.display_name, u.is_active,
            COUNT(DISTINCT c.id)::int AS course_count,
            MIN(e.enrolled_at) AS first_enrolled_at,
            json_agg(
              json_build_object('id', c.id, 'title', c.title)
              ORDER BY c.title
            ) AS courses
     FROM courses c
     JOIN enrollments e ON e.course_id = c.id
     JOIN users u ON u.id = e.student_id
     WHERE c.lecturer_id = $1
     GROUP BY u.id, u.email, u.display_name, u.is_active
     ORDER BY u.display_name NULLS LAST, u.email`,
    [lecturerId]
  );
  return result.rows;
};

// ── Finding somebody to add ─────────────────────────────────────────────────

// Below this, the search answers nothing at all.
//
// This is the whole privacy design of the feature, and it is deliberately not a
// filter on role. A lecturer needs to add people by name, and the obvious way to
// let them — hand back the membership list — turns every approved lecturer into
// a holder of the community's address book. A search that refuses to answer a
// one-character query cannot be walked: "א" returns nothing, so there is no
// first page to page through.
const MIN_SEARCH_LENGTH = 2;

// And a ceiling, so a two-character query that matches half the membership still
// cannot be used to enumerate it.
const SEARCH_LIMIT = 20;

/**
 * People this lecturer could add to this course.
 *
 * Deliberately NOT restricted to role='student'. Enrolling a lecturer in a
 * colleague's course is a documented, intended case — see the comments in the
 * client's App.jsx and Navbar.jsx — so filtering to students here would quietly
 * remove a capability the rest of the app assumes.
 *
 * Excluded instead: people already enrolled (adding them is a no-op that would
 * only produce a confusing 409), the course's own lecturer (enrolling yourself
 * in your own course means nothing), and deactivated accounts.
 */
// The minimum and the LIMIT alone did not stop enumeration: a script walking
// two-letter pairs, or substrings like "@gmail", collected the membership 20 at
// a time with every address attached. Three more limits close that:
//
//   * the email is matched only from its START, so "@gmail" matches nobody —
//     the name is what is searched as a substring, which is how people look
//     somebody up anyway;
//   * the address comes back MASKED (see maskEmail), enough to tell two people
//     with the same name apart and not enough to harvest;
//   * the route is rate limited per user (routersCourses).
export const maskEmail = (email) => {
  const [local = "", domain = ""] = String(email ?? "").split("@");
  if (!domain) return local ? `${local.slice(0, 1)}***` : "";
  return `${local.slice(0, 2)}***@${domain}`;
};

export const searchEnrollableUsers = async (courseId, query) => {
  const term = typeof query === "string" ? query.trim() : "";
  // An empty answer, not an error: the caller is a search box that is still
  // being typed into, and a 400 per keystroke is noise, not a guard.
  if (term.length < MIN_SEARCH_LENGTH) return [];

  await getCourseById(courseId);

  const result = await pool.query(
    `SELECT u.id, u.email, u.display_name, u.role
     FROM users u
     WHERE u.is_active = TRUE
       AND (u.display_name ILIKE $2 OR u.email ILIKE $4)
       AND NOT EXISTS (
         SELECT 1 FROM enrollments e
         WHERE e.course_id = $1 AND e.student_id = u.id
       )
       AND u.id <> COALESCE((SELECT lecturer_id FROM courses WHERE id = $1), 0)
     ORDER BY u.display_name NULLS LAST, u.email
     LIMIT $3`,
    [courseId, `%${escapeLike(term)}%`, SEARCH_LIMIT, `${escapeLike(term)}%`]
  );
  return result.rows.map((row) => ({ ...row, email: maskEmail(row.email) }));
};

// A pasted class list: which of these people are members, one answer per entry
// in the order given. Whole addresses and whole names only — nothing here
// completes a part of one, so a list says about somebody only what whoever
// wrote it already knew.
//
//   found      one member, who can be added
//   enrolled   in the course already (or teaching it)
//   ambiguous  several members of that name; the search tells them apart
//   unknown    nobody
export const matchPeople = async (courseId, entries) => {
  const { rows } = await pool.query(
    `SELECT q.n::int AS n, u.id, u.display_name, u.email,
            (e.student_id IS NOT NULL OR u.id = c.lecturer_id) AS in_course
       FROM unnest($2::text[]) WITH ORDINALITY AS q(entry, n)
       JOIN courses c ON c.id = $1
       JOIN users u ON u.is_active = TRUE
        AND (lower(u.email) = lower(q.entry)
          OR lower(regexp_replace(btrim(u.display_name), '\\s+', ' ', 'g')) = lower(q.entry))
       LEFT JOIN enrollments e ON e.course_id = c.id AND e.student_id = u.id
      ORDER BY q.n, u.id`,
    [courseId, entries]
  );
  return entries.map((entry, i) => {
    const people = rows.filter((row) => row.n === i + 1);
    const open = people.filter((row) => !row.in_course);
    if (people.length === 0) return { entry, status: "unknown" };
    if (open.length === 0) return { entry, status: "enrolled" };
    if (people.length > 1) return { entry, status: "ambiguous" };
    const [{ id, display_name, email }] = open;
    return { entry, status: "found", user: { id, display_name, email: maskEmail(email) } };
  });
};
