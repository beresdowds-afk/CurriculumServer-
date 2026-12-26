import React, { useEffect, useState } from 'react';
import { BookOpen, RefreshCw, ShieldCheck } from 'lucide-react';
import type { F18StudentPublicationRecord } from '../../packages/shared-types/src/teachersSuite';
import { teachersSuiteClient } from '../services/teachersSuiteClient';

interface StudentF18LectureNotesLibraryProps {
  studentId: string;
  tenantId: string;
  schoolId: string;
  classGrade: string;
  academicSession?: string;
}

export const StudentF18LectureNotesLibrary: React.FC<StudentF18LectureNotesLibraryProps> = ({
  studentId,
  tenantId,
  schoolId,
  classGrade,
  academicSession = '2025/2026'
}) => {
  const [publications, setPublications] = useState<F18StudentPublicationRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const loadLibrary = async () => {
    setLoading(true);
    try {
      const items = await teachersSuiteClient.listStudentLibraryF18({
        studentId,
        tenantId,
        schoolId,
        classGrade,
        academicSession
      });
      setPublications(items);
      if (items.length > 0 && !selectedId) {
        setSelectedId(items[0].publicationId);
      }
    } catch {
      setPublications([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadLibrary();
  }, [studentId, tenantId, schoolId, classGrade, academicSession]);

  const activePub = publications.find(p => p.publicationId === selectedId) || publications[0] || null;

  return (
    <section className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-teal-700" />
            F18 Student Lecture Notes Library
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Approved lecture notes published for {classGrade} ({academicSession}) &middot; Strictly scoped to your school
            and class.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadLibrary()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {publications.length === 0 ? (
        <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-600 flex items-center gap-2.5">
          <ShieldCheck className="w-4 h-4 text-teal-700 shrink-0" />
          <span>
            No F18 Student Lecture Notes have been published for {classGrade} ({academicSession}) yet. Once your subject
            teacher approves and publishes from Teacher&apos;s Suite, they appear here automatically.
          </span>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
          <div className="md:col-span-5 space-y-2">
            {publications.map(pub => (
              <button
                key={pub.publicationId}
                type="button"
                onClick={() => setSelectedId(pub.publicationId)}
                className={`w-full text-left p-3 rounded-xl border transition-colors ${
                  activePub?.publicationId === pub.publicationId
                    ? 'border-teal-700 bg-teal-50/50'
                    : 'border-slate-200 hover:bg-slate-50'
                }`}
              >
                <div className="text-xs font-bold text-slate-900">{pub.title}</div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  {pub.subject} &middot; {pub.term} &middot; v{pub.publicationVersion}
                </div>
              </button>
            ))}
          </div>

          {activePub && (
            <div className="md:col-span-7 p-4 rounded-xl bg-stone-50 border border-slate-200 space-y-3 text-xs">
              <div>
                <h4 className="text-sm font-bold text-slate-900">{activePub.title}</h4>
                <p className="text-slate-600 mt-1">{activePub.approvedSnapshot.overview}</p>
              </div>
              <div>
                <div className="font-semibold text-slate-900 mb-1">Key Explanations</div>
                <div className="space-y-1.5">
                  {activePub.approvedSnapshot.keyConceptsAndExplanations.map((c, idx) => (
                    <div key={idx} className="p-2.5 rounded-lg bg-white border border-slate-200">
                      <div className="font-semibold text-slate-800">{c.heading}</div>
                      <p className="text-slate-600 mt-0.5">{c.explanation}</p>
                    </div>
                  ))}
                </div>
              </div>
              <div>
                <div className="font-semibold text-slate-900 mb-1">Summary Takeaways</div>
                <ul className="list-disc pl-4 space-y-0.5 text-slate-700">
                  {activePub.approvedSnapshot.summaryTakeaways.map((t, idx) => (
                    <li key={idx}>{t}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
