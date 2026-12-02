import { creditsAwardedForStudent, externalStudentIdentifier, studentAcademicRisk, studentDisplayName } from "./rules";
import type { AppData, Student } from "./types";

export interface StudentDirectoryRow {
  student: Student;
  name: string;
  identifier: string;
  credits: number;
  risk: ReturnType<typeof studentAcademicRisk>;
}

export function studentDirectoryRows(data: Pick<AppData, "students" | "enrolments" | "encounters" | "examResults">): StudentDirectoryRow[] {
  return data.students.map(student => {
    // Directory payloads contain identity and summary facts, never profile notes or evidence.
    const identity: Student = {
      id: student.id, firstName: student.firstName, lastName: student.lastName,
      cccuStudentId: student.cccuStudentId, temporaryId: student.temporaryId,
      email: student.email, phone: student.phone, programme: student.programme,
      status: student.status, admissionStage: student.admissionStage
    };
    return { student: identity, name: studentDisplayName(student), identifier: externalStudentIdentifier(student),
      credits: creditsAwardedForStudent(student.id, data.enrolments), risk: studentAcademicRisk(student.id, data) };
  });
}
