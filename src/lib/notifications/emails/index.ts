import { renderReceipt } from './receipt'
import { renderOnTheWay } from './on_the_way'
import { renderAtGate } from './at_gate'
import { renderRiderArrived } from './rider_arrived'
import { renderDelivered } from './delivered'
import { renderCancelledRefund } from './cancelled_refund'
import { renderNoShow } from './no_show'
import { renderVendorMissed } from './vendor_missed'
import { renderPayout } from './payout'
import { renderPayoutFailed } from './payout_failed'
import { renderWelcome } from './welcome'
import { renderApproved } from './approved'
import { renderRiderApproved } from './rider_approved'
import { renderAdminAlert } from './admin_alert'
import { renderAdminVendorSilent } from './admin_vendor_silent'
import { renderAdminPaymentIssue } from './admin_payment_issue'
import { renderAdminNewApplication } from './admin_new_application'
import { renderVendorNewOrder } from './vendor_new_order'
import { renderSupportTicketConfirm } from './support_ticket_confirm'
import { renderAdminSupportTicket } from './admin_support_ticket'

type EmailResult = { html: string; text: string }
type Renderer = (payload: Record<string, unknown>) => EmailResult

const renderers: Record<string, Renderer> = {
  receipt:                renderReceipt,
  vendor_new_order:       renderVendorNewOrder,
  on_the_way:             renderOnTheWay,
  at_gate:                renderAtGate,
  rider_arrived:          renderRiderArrived,
  delivered:              renderDelivered,
  cancelled_refund:       renderCancelledRefund,
  no_show:                renderNoShow,
  vendor_missed:          renderVendorMissed,
  payout:                 renderPayout,
  payout_failed:          renderPayoutFailed,
  welcome:                renderWelcome,
  approved:               renderApproved,
  rider_approved:         renderRiderApproved,
  admin_alert:            renderAdminAlert,
  admin_vendor_silent:    renderAdminVendorSilent,
  admin_payment_issue:    renderAdminPaymentIssue,
  admin_new_application:  renderAdminNewApplication,
  support_ticket_confirm: renderSupportTicketConfirm,
  admin_support_ticket:   renderAdminSupportTicket,
}

export function renderTemplate(
  template: string,
  payload: Record<string, unknown>,
): EmailResult | null {
  const render = renderers[template]
  if (!render) return null
  return render(payload)
}
