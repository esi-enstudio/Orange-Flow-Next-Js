from app.models.base import Base
from app.models.user import User
from app.models.role import Role
from app.models.house import House
from app.models.retailer import Retailer
from app.models.route import Route, RetailerRoute, EmployeeRoute
from app.models.bts import BTS
from app.models.employee import Employee
from app.models.employee_document import EmployeeDocument
from app.models.house_document import HouseDocument
from app.models.supervisor_assignment import SupervisorRSOAssignment
from app.models.rso_bp_assignment import RSOBPAssignment
from app.models.activation import Activation
from app.models.itopup_detail import ITopUpDetail
from app.models.live_c2c import LiveC2CRow
from app.models.live_c2c_automation import LiveC2CAutomationConfig, LiveC2CInboundFile
from app.models.live_activation import LiveActivation
from app.models.scratch_card_issue import ScratchCardIssue
from app.models.scratch_card_serial import ScratchCardSerial
from app.models.sim_issue import SimIssue
from app.models.house_target import HouseTarget
from app.models.supervisor_target import SupervisorTarget
from app.models.rso_target import RSOTarget
from app.models.subscription import SubscriptionPackage, HouseSubscription
from app.models.mela import Mela, MelaEligibleBTS
from app.models.product import Product, ProductCodeHistory
from app.models.lifting import LiftingRecord, LiftingProduct
from app.models.ga_filter import GAProductFilter, FilterTag, RetailerFilter
from app.models.retailer_marking import RetailerMarking, RetailerMarkingAssignment
from app.models.rule_config import (
    RuleContext,
    ReportRuleMaster,
    RuleExcludedProductCode,
    RuleExcludedRetailerType,
    RuleIncludedEmployeeId,
)
from app.models.sync_history import SyncHistory
from app.models.role import Permission
from app.models.user import user_houses, user_roles
from app.models.todo import Todo

from app.models.app_setting import AppSetting
from app.models.bp_target import BpTarget
from app.models.commission import (
    StatementBatch, CampaignType, CampaignTransaction,
    FinancialEntry, CommissionAuditLog, CommissionStaging,
)
from app.models.cv import CV
from app.models.activity_log import ActivityLog
from app.models.zoom_in import (
    ZoomInEventType, ZoomInActivity,
    ZoomInAllocation, ZoomInEvent,
    ZoomInEventBTS, ZoomInEventRSO, ZoomInEventBP, ZoomInEventRetailer,
)
from app.models.sim_inventory import SimInventory
from app.models.field_sales import Sale, SaleLine, SaleSerialLine
from app.models.stock import (
    InventoryLedger,
    ProductBatch,
    SerialUnit,
    StockBalance,
    StockDocument,
    StockDocumentLine,
    StockLocation,
    StockSerialLine,
)
from app.models.finance import (
    CashAccount,
    CashTransaction,
    DailyClosing,
    Expense,
    ExpenseCategory,
    Receipt,
    TopupEntry,
)
from app.models.ev_kit_inventory import EvKitInventory
from app.models.sim_replacement_request import SimReplacementRequest
from app.models.sim_replacement_log import SimReplacementLog
from app.models.sim_stock_movement import SimStockMovement
from app.models.itopup_balance import ITopUpBalance, ITopUpBalanceLedger, ITopUpTransfer
from app.models.otp import OTP
from app.models.whatsapp_schedule import WhatsAppSchedule
from app.models.whatsapp_delivery_log import WhatsAppDeliveryLog
from app.models.whatsapp_contact import WhatsAppContact
from app.models.whatsapp_connection import WhatsappConnection, whatsapp_connection_houses
from app.models.telegram_bot import TelegramBot, telegram_bot_houses
from app.models.invoice import Invoice
from app.models.payment import Payment, Refund
from app.models.payment_method import PaymentMethod
from app.models.subscription_change_log import SubscriptionChangeLog
from app.models.database_backup import DatabaseBackup
from app.models.restore_point import RestorePoint
from app.models.notification import Notification
from app.models.employee_location import EmployeeLiveLocation, EmployeeLocation
from app.models.system_monitoring import SystemMetricSample, ContainerMetricSample, MonitoringAlert, AutomationJobRecord
from app.models.documents import (
    DocumentType,
    DocumentTemplate,
    DocumentTemplatePage,
    DocumentTemplateVersion,
    DocumentLetterhead,
    DocumentSignatory,
    GeneratedDocument,
    GeneratedDocumentPage,
    DocumentVersion,
    DocumentNumberSequence,
)

