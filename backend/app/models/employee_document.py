from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
)
from sqlalchemy.orm import relationship

from app.models.base import Base
from app.utils.timezone import now_naive

# Document types accepted for employee attachments.
# Keep in sync with the frontend list in
# frontend/src/components/employees/EmployeeAttachmentsPanel.tsx
EMPLOYEE_DOCUMENT_TYPES = (
    "voter_id",
    "nid",
    "education_certificate",
    "experience_certificate",
    "driving_license",
    "bank_document",
    "appointment_letter",
    "medical_certificate",
    "resignation_letter",
    "other",
)


class EmployeeDocument(Base):
    """A private file owned by an employee, a document draft, or both.

    Employee-owned rows are the historical attachments (NID, certificate, ...)
    surfaced by the employee UI. Document-owned rows are generation inputs;
    ``input_key`` identifies the registry field the file supplies. The initial
    generation flow sets both owners; a future employee-less flow sets only
    ``generated_document_id``. A row with no owner at all is invalid.
    Files are stored inside a private directory and are only reachable through
    permission-guarded download endpoints - never through the public /uploads
    mount.
    """

    __tablename__ = "employee_documents"

    id = Column(Integer, primary_key=True)
    employee_id = Column(Integer, ForeignKey("employees.id"), nullable=True, index=True)
    generated_document_id = Column(
        Integer, ForeignKey("generated_documents.id"), nullable=True, index=True
    )
    house_id = Column(Integer, ForeignKey("houses.id"), nullable=False, index=True)

    doc_type = Column(String(40), nullable=False, default="other",
                      comment="nid, education_certificate, ...")
    input_key = Column(String(100), nullable=True, comment="Registry field key for generation inputs")
    title = Column(String(200), nullable=True)
    file_name = Column(String(255), nullable=False, comment="Original file name, for display/download")
    storage_path = Column(String(500), nullable=False, comment="Relative path inside the private storage root")
    file_size = Column(Integer, nullable=False, default=0)
    mime_type = Column(String(120), nullable=True)

    uploaded_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_naive)
    updated_at = Column(DateTime, default=now_naive, onupdate=now_naive)

    is_deleted = Column(Boolean, default=False, nullable=False, index=True)
    deleted_at = Column(DateTime, nullable=True)
    deleted_by = Column(Integer, ForeignKey("users.id"), nullable=True)

    __table_args__ = (
        Index("ix_employee_documents_employee_active", "employee_id", "is_deleted"),
        Index("ix_employee_documents_generated_input", "generated_document_id", "input_key"),
        CheckConstraint(
            "employee_id IS NOT NULL OR generated_document_id IS NOT NULL",
            name="ck_employee_document_owner",
        ),
    )

    employee = relationship("Employee", back_populates="documents")
